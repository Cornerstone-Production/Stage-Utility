import { strict as assert } from "node:assert";
import { test } from "node:test";
import { integrationConfigProblem } from "./settings-rules.js";
import { configNumber, configPort, hostPortOf } from "./integration-targets.js";

test("a saved number is a number, not the digits a string starts with", () => {
  assert.ok(Number.isNaN(configNumber("4455abc")));
  assert.equal(configNumber(" 4455 "), 4455);
});

test("a saved port is a whole number from 1 to 65535 or nothing", () => {
  for (const bad of ["4455abc", 1.5, "1.5", 70000, 0, "", null, undefined, {}]) assert.equal(configPort(bad), null, JSON.stringify(bad));
  assert.equal(configPort("65535"), 65535);
  assert.equal(configPort(1), 1);
});

test("a stored port that is not a port falls back to the integration's default", () => {
  assert.equal(hostPortOf({ host: "h", port: 70000 }, 4455).port, 4455);
  assert.equal(hostPortOf({ host: "h", port: "4455abc" }, null).port, null);
});

test("a valid or cleared integration port is not a problem", () => {
  for (const port of [4455, "4455", 65535, "", null, undefined]) {
    assert.equal(integrationConfigProblem("obs", { host: "h", port }), null, JSON.stringify(port));
  }
  assert.equal(integrationConfigProblem("propresenter", { instances: [{ id: "a", port: 1025 }] }), null);
});
