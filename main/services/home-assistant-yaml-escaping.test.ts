// The generated Home Assistant YAML survives any text a rule can carry.
//
// `says`, a rule's name, a cue name, a former name and a pair base all reach the
// document. The save path checks cue names, but a loaded or restored rules file
// is kept as it is, so each is hostile input here. Home Assistant parses with
// PyYAML, which refuses the WHOLE file over one control character, so a single
// bad name cost every cue. Each case builds the document and parses it with the
// `yaml` package (a devDependency), then reads the values back.

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { parse } from "yaml";
import { homeAssistantYaml } from "./home-assistant-yaml.js";
import { CALL_TRIGGER_ID } from "./cue-aliases.js";
import type { Rule } from "../types/automation.js";

const BASE = "http://192.168.1.50:8788";

function cue(name: string, says: string, ruleName = name, params: Record<string, string> = {}): Rule {
  return {
    id: `id-${name}`,
    name: ruleName,
    enabled: true,
    trigger: { id: CALL_TRIGGER_ID, params: { name, says, aliases: "", ...params } },
    conditions: [],
    action: { id: "log.message", params: { message: "x" } },
    cooldownSec: 0,
    oncePerService: false,
  };
}

/** What PyYAML will not read raw: anything outside YAML 1.1's printable set (newline allowed between lines). */
// eslint-disable-next-line no-control-regex -- the point
const UNPRINTABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\ufffe\uffff]/;

function generate(rules: Rule[]): { text: string; doc: Record<string, unknown> } {
  const text = homeAssistantYaml(rules, BASE);
  assert.equal(UNPRINTABLE.test(text), false, "an unprintable character reached the document raw");
  return { text, doc: parse(text) as Record<string, unknown> };
}

const switchNames = (doc: Record<string, unknown>): string[] =>
  ((doc.template as { switch: { name: string }[] }[])[0]!.switch).map((s) => s.name);

describe("homeAssistantYaml escaping", () => {
  test("every control character in `says` parses and reads back exactly", () => {
    const nasty = "A\u000bB\u001bC\u007fD\u0085E\u2028F\u0000G\ufeffH";
    const { doc } = generate([cue("a_on", `${nasty} on`), cue("a_off", `${nasty} off`), cue("macro", `Macro ${nasty}`)]);
    assert.deepEqual(switchNames(doc), [nasty]);
    const scripts = doc.script as Record<string, { alias: string }>;
    assert.equal(scripts.macro!.alias, `Macro ${nasty}`);
  });

  test("a rule name with a control character parses", () => {
    const { doc } = generate([cue("x_on", "", "Rule\u001bname on"), cue("x_off", "", "Rule\u001bname off")]);
    assert.deepEqual(switchNames(doc), ["Rule\u001bname"]);
  });

  test("a Jinja delimiter in `says` is shown, not rendered", () => {
    const { doc } = generate([cue("j_on", "Lights {{ 1+1 }} on"), cue("j_off", "Lights {{ 1+1 }} off")]);
    // Home Assistant reads a switch's `name` as a template, so the text is wrapped
    // in {% raw %} and renders back to exactly what was typed.
    assert.deepEqual(switchNames(doc), ["{% raw %}Lights {{ 1+1 }}{% endraw %}"]);
  });

  test("an `endraw` typed into `says` cannot end the wrapper", () => {
    const { doc } = generate([cue("e_on", "{{ x }}{% endraw %}{{ y }} on"), cue("e_off", "{{ x }}{% endraw %}{{ y }} off")]);
    const name = switchNames(doc)[0]!;
    assert.equal(name.match(/\{%-?\s*endraw/g)?.length, 1, name);
    assert.ok(name.endsWith("{% endraw %}"));
  });

  test("text with no Jinja delimiter is left alone", () => {
    const { doc } = generate([cue("p_on", "Plain { brace on"), cue("p_off", "Plain { brace off")]);
    assert.deepEqual(switchNames(doc), ["Plain { brace"]);
  });

  test("a newline in a former name stays inside its comment", () => {
    const { text, doc } = generate([
      cue("screens_on", "Screens on", "Screens on", { aliases: "old\nrest_command:\n  injected: 1" }),
      cue("screens_off", "Screens off"),
    ]);
    assert.equal(text.includes("injected: 1\n"), false, "the former name added lines of its own");
    assert.deepEqual(Object.keys(doc.rest_command as object), ["su_screens_on", "su_screens_off"]);
  });

  test("a quote, backslash or newline in a cue name is a key that parses", () => {
    const { doc } = generate([cue('weird"na\nme\\x', "Weird")]);
    const keys = Object.keys(doc.rest_command as object);
    assert.deepEqual(keys, ['su_weird"na\nme\\x']);
    const scripts = Object.keys(doc.script as object);
    assert.deepEqual(scripts, ['weird"na\nme\\x']);
  });

  test("a quote or newline in a pair base keeps the state template and the sensor list parseable", () => {
    const base = "it's \"x\"\\\n";
    const { doc } = generate([
      cue(`${base}_on`, "Pair on", "Pair on", { stateVariable: "v" }),
      cue(`${base}_off`, "Pair off", "Pair off", { stateVariable: "v" }),
    ]);
    const sw = (doc.template as { switch: { state: string; unique_id: string }[] }[])[0]!.switch[0]!;
    assert.equal(sw.unique_id, `stage_utility_${base}`);
    // The Jinja literal is escaped too: the quote does not end it.
    assert.ok(sw.state.includes("it\\'s"), sw.state);
    const sensor = (doc.rest as { sensor: { json_attributes: string[] }[] }[])[0]!.sensor[0]!;
    assert.deepEqual(sensor.json_attributes, [base]);
  });
});
