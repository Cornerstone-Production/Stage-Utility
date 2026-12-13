// The header that marks where the service starts. It is read by the live
// countdown, the derived item clock and the automation schedule, so a header
// that merely CONTAINS the words is a wrong anchor for all three: "Pre-Service
// Start" and "Countdown to service start" are items above the service, and
// anchoring on them moved every pre-service item into the service.

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isServiceStartHeader } from "./pco-plan-markers.js";

describe("isServiceStartHeader", () => {
  it("accepts the service start header however it is written", () => {
    for (const title of [
      "SERVICE START",
      "Service Start",
      "service start",
      "** SERVICE START **",
      "Service Start 9:30",
      "SERVICE STARTS",
      "Start of Service",
      "SERVICE BEGINS",
    ]) {
      assert.equal(isServiceStartHeader(title), true, title);
    }
  });

  it("refuses a header that only mentions the service start", () => {
    for (const title of [
      "Pre-Service Start",
      "Countdown to service start",
      "Before service start",
      "Pre-service",
      "Service order",
      "",
    ]) {
      assert.equal(isServiceStartHeader(title), false, title);
    }
  });
});
