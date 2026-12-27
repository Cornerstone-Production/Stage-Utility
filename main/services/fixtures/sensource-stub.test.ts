// The SenSource suites' shared reset must leave nothing of a previous case
// behind. It drives the service's real configure(); a hand-written list of
// fields missed the SafeSpace state, the attendance anchor and the poll epoch,
// which a later case would have inherited by test order. And the stand-in for
// Vea must answer a request as it was set to when the request was sent.

import assert from "node:assert/strict";
import { test } from "node:test";

import { tempDataDir } from "./temp-data-dir.js";
import { sensourceNetwork } from "./sensource-stub.js";

tempDataDir("stage-sensource-stub-", { home: true });

const { sensourceService } = await import("../sensource-service.js");
const { resetService, stubSchedulers } = await import("./sensource-stub.js");
const { answers } = sensourceNetwork();

type Leaky = {
  attendanceAnchor: unknown;
  pollEpoch: number;
  safeSpaceAt: unknown;
  veaOccupancy: number | null;
  attendanceInFlight: boolean;
  running: boolean;
};
const svc = sensourceService as unknown as Leaky;

const CFG = {
  clientId: "c",
  clientSecret: "s",
  apiToken: null,
  pollSeconds: 15,
  attendancePollSeconds: 15,
  locationId: null,
  zoneIds: [],
  safeSpaceId: null,
  safeSpaceEnabled: false,
  safeSpacePollSeconds: 10,
};

test("resetService clears what a previous case left in the service", () => {
  stubSchedulers(sensourceService);
  svc.attendanceAnchor = { at: 1 };
  svc.safeSpaceAt = { occupancy: 9, at: 1 };
  svc.veaOccupancy = 9;
  svc.attendanceInFlight = true;
  const epoch = svc.pollEpoch;

  resetService(sensourceService, CFG);

  assert.equal(svc.attendanceAnchor, null, "the attendance anchor leaked into the next case");
  assert.equal(svc.safeSpaceAt, null, "SafeSpace's last reading leaked into the next case");
  assert.equal(svc.veaOccupancy, null, "Vea's occupancy leaked into the next case");
  assert.equal(svc.attendanceInFlight, false, "a runtime flag leaked into the next case");
  assert.equal(svc.pollEpoch, epoch + 1, "an in-flight poll from the last case was not cut off");
  assert.equal(svc.running, true);
});

const TRAFFIC =
  "https://vea.sensourceinc.com/api/data/traffic?relativeDate=today&dateGroupings=day&entityType=zone&metrics=ins%2Couts&excludeClosedHours=true";
const ZONE = (id: string) => ({ results: [{ zoneId: id, name: id, sumins: 1, sumouts: 0 }] });

test("a request that is held keeps the answers it was sent with", async () => {
  // The poll's requests go out together and some come back late; a test that
  // changes how Vea answers while one is out is asking what THAT one sees.
  answers({
    trafficDelayMs: 20,
    trafficStatus: () => 503,
    traffic: () => ZONE("sent-with"),
  });
  const refused = fetch(TRAFFIC);
  answers({ trafficDelayMs: 20, traffic: () => ZONE("sent-with") });
  const answered = fetch(TRAFFIC);
  answers({ trafficDelayMs: 20, dataStatus: () => 401, rejectBody: () => "sent-with" });
  const rejected = fetch(TRAFFIC);
  answers({ rejectBody: () => "set-later", trafficStatus: () => 500, traffic: () => ZONE("set-later") });

  assert.equal((await refused).status, 503, "the held request was answered with the status set after it was sent");
  const late = await answered;
  assert.equal(late.status, 200, "the held request was answered with the status set after it was sent");
  assert.deepEqual(await late.json(), ZONE("sent-with"), "the held request was answered with the body set after it was sent");
  assert.equal(await (await rejected).text(), "sent-with", "the held request was refused in words set after it was sent");
});

test("answers() with nothing puts the healthy answers back", async () => {
  answers({ trafficStatus: () => 503 });
  assert.equal((await fetch(TRAFFIC)).status, 503);
  answers();
  assert.equal((await fetch(TRAFFIC)).status, 200, "the answers set by the last test were still in force");
});
