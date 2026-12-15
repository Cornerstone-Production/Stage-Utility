// A by-person slot shows its person whether or not they are on the plan.
//
// Driven through the real controller against a real temp data dir. Only
// `pcoServicesApi.getPerson` is stubbed: it is the network. What is pinned is that
// resolution asks for the unrostered person, that the answer reaches the slot and
// is broadcast, and that nothing is read without credentials.

import assert from "node:assert/strict";
import { describe, it, before, beforeEach, after } from "node:test";
import { tempDataDir } from "./fixtures/temp-data-dir.js";
import { setPcoAccount } from "./fixtures/pco-request.js";
import type { Slot, TeamMemberDTO } from "../types/stage.js";

tempDataDir("stage-person-slot-", { home: true });

const { stageController } = await import("./stage-controller.js");
const { pcoHttp } = await import("./pco-http.js");
const { pcoServicesApi } = await import("./pco-services-api.js");

type Mutable = {
  state: Record<string, unknown>;
  broadcast: () => void;
  teamMembers: TeamMemberDTO[];
  personDirectory: { reset: () => void };
};
const ctl = stageController as unknown as Mutable;

function personSlot(id: string, personId: string): Slot {
  return {
    id,
    channel: "01",
    order: 0,
    link: { kind: "pco", matchBy: "person", personId },
    deviceBinding: null,
    displayName: null,
    photoUrl: null,
    device: { status: "none", rf: null, battery: null, freq: null, audioLevel: null, charge: null, iemCharge: null, label: null, iemLabel: null },
  } as unknown as Slot;
}

const tick = () => new Promise<void>((r) => setTimeout(r, 0));
let asked: string[] = [];
let broadcasts = 0;
const realGet = pcoServicesApi.getPerson.bind(pcoServicesApi);

before(() => {
  ctl.broadcast = () => {
    broadcasts++;
  };
  (pcoServicesApi as unknown as { getPerson: unknown }).getPerson = async (id: string) => {
    asked.push(id);
    return id === "100000002" ? { name: "Jordan Lee", photoUrl: null } : null;
  };
});

after(async () => {
  (pcoServicesApi as unknown as { getPerson: unknown }).getPerson = realGet;
});

beforeEach(() => {
  ctl.personDirectory.reset();
  ctl.teamMembers = [];
  setPcoAccount(pcoHttp, "app", "secret");
  asked = [];
  broadcasts = 0;
});

describe("a by-person slot whose person is not on the plan", () => {
  it("is read from Planning Center, broadcast, and then shows the person", async () => {
    const board = [personSlot("s1", "AC100000002")];
    const first = await stageController.resolveSlotsPreview(board);
    assert.deepEqual(asked, ["100000002"], "the unrostered person was never read");
    assert.equal(first.slots[0]?.displayName ?? null, null);
    await tick();
    assert.ok(broadcasts > 0, "the person landed but nothing was broadcast");
    const second = await stageController.resolveSlotsPreview(board);
    assert.equal(second.slots[0]?.displayName, "Jordan Lee", "an unscheduled person never filled the slot");
    assert.deepEqual(asked, ["100000002"], "the person was read twice");
  });

  it("is not read without Planning Center credentials", async () => {
    setPcoAccount(pcoHttp, null, null);
    await stageController.resolveSlotsPreview([personSlot("s1", "100000002")]);
    assert.deepEqual(asked, []);
  });

  it("is read again after the Planning Center credentials change", async () => {
    // configure also recomputes the service windows, which is network; that is
    // not what this pins, so it is silenced.
    const refresh = (ctl as unknown as { refreshServiceWindows: unknown }).refreshServiceWindows;
    (ctl as unknown as { refreshServiceWindows: unknown }).refreshServiceWindows = async () => {};
    try {
      const board = [personSlot("s1", "100000002")];
      await stageController.resolveSlotsPreview(board);
      await tick();
      pcoHttp.configure("other-app", "other-secret");
      await stageController.resolveSlotsPreview(board);
      assert.deepEqual(asked, ["100000002", "100000002"], "a person read under the old credentials was kept");
    } finally {
      (ctl as unknown as { refreshServiceWindows: unknown }).refreshServiceWindows = refresh;
    }
  });

  it("is not read when the roster already has them", async () => {
    ctl.teamMembers = [
      { id: "m1", name: "Jordan (roster)", personId: "100000002", photoUrl: null, teamPositionName: "Audio - MON (M1)", teamName: null, status: "C", notes: null },
    ];
    const r = await stageController.resolveSlotsPreview([personSlot("s1", "100000002")]);
    assert.equal(r.slots[0]?.displayName, "Jordan (roster)");
    assert.deepEqual(asked, []);
  });
});

// The suite above stubs getPerson, so it cannot see what getPerson asks PCO. This
// one stubs only the network beneath it: Services answers 404 for a person who was
// never added to Services (the case that left a by-person slot empty in
// production), People knows them. The real path -- slot, directory, getPerson,
// request -- must still draw their name and photo.
describe("a by-person slot for someone only in People, end to end", () => {
  it("shows their name and photo", async () => {
    (pcoServicesApi as unknown as { getPerson: unknown }).getPerson = realGet;
    pcoServicesApi.clearCache();
    const svc = pcoHttp as unknown as { pcoFetch: (url: string) => Promise<Response> };
    const realFetch = svc.pcoFetch;
    svc.pcoFetch = async (url: string) =>
      url.includes("/people/v2/")
        ? new Response(
            JSON.stringify({
              data: { id: "115021752", type: "Person", attributes: { name: "Sam Okoye", avatar: "https://avatars.planningcenteronline.com/uploads/person/9/x.jpg?g=62x62%23" } },
            }),
            { status: 200 },
          )
        : new Response(JSON.stringify({ errors: [{ status: "404" }] }), { status: 404 });
    try {
      const board = [personSlot("s1", "AC115021752")];
      await stageController.resolveSlotsPreview(board);
      await new Promise<void>((r) => setTimeout(r, 50));
      const r = await stageController.resolveSlotsPreview(board);
      assert.equal(r.slots[0]?.displayName, "Sam Okoye");
      assert.match(r.slots[0]?.photoUrl ?? "", /^https:\/\/avatars\./);
    } finally {
      svc.pcoFetch = realFetch;
    }
  });
});
