// A team_members read includes Person and Team nodes. PCO ids are unique per
// type, not across types, so a Person and a Team can share an id. Only the
// network is stubbed (pcoFetch); the join is the real code.

import assert from "node:assert/strict";
import { setPcoAccount } from "./fixtures/pco-request.js";
import { afterEach, beforeEach, describe, it } from "node:test";

import { pcoServicesApi } from "./pco-services-api.js";
import { pcoHttp } from "./pco-http.js";

setPcoAccount(pcoHttp, "app", "secret");

type Fetcher = { pcoFetch: (url: string, appId: string, secret: string) => Promise<Response> };
const svc = pcoHttp as unknown as Fetcher;
const realFetch = svc.pcoFetch;

describe("team members: included nodes", () => {
  beforeEach(() => pcoServicesApi.clearCache());
  afterEach(() => {
    svc.pcoFetch = realFetch;
  });

  /** One member pointing at Person 7 and Team 7, the two included nodes in the order given. */
  async function read(order: "person-first" | "team-first") {
    const person = { type: "Person", id: "7", attributes: { photo_thumbnail_url: "https://avatars.planningcenteronline.com/uploads/person/7/a.jpg?g=224x224%23" } };
    const team = { type: "Team", id: "7", attributes: { name: "Band" } };
    const body = {
      data: [
        {
          id: "m1",
          type: "PlanPerson",
          attributes: { name: "Alex", status: "C" },
          relationships: { person: { data: { type: "Person", id: "7" } }, team: { data: { type: "Team", id: "7" } } },
        },
      ],
      included: order === "person-first" ? [person, team] : [team, person],
    };
    svc.pcoFetch = async () => new Response(JSON.stringify(body), { status: 200 });
    const [member] = await pcoServicesApi.listTeamMembers("11", "21");
    return member;
  }

  for (const order of ["person-first", "team-first"] as const) {
    it(`a Person and a Team with the same id each keep their own attributes (${order})`, async () => {
      const member = await read(order);
      assert.equal(member?.teamName, "Band");
      assert.match(member?.photoUrl ?? "", /person\/7\/a\.jpg/);
    });
  }
});
