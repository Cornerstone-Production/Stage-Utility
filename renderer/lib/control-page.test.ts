// The plain control page (public/control.html), run whole in jsdom against a
// stand-in for the network: its plan dropdown names the plan being followed.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test, type TestContext } from "node:test";

import { JSDOM } from "jsdom";

import { settle } from "../test-dom.js";

const HTML = readFileSync(new URL("../../public/control.html", import.meta.url), "utf8");
const PLANS = [
  { id: "p1", title: "Sunday One" },
  { id: "p2", title: "Sunday Two" },
];

/** The page, following `p1`. `poll` is one tick of its own 3-second state poll. */
async function openPage(t: TestContext) {
  let planId: string | null = "p1";
  let refusePick = false;
  let poll = () => {};
  const alerts: string[] = [];
  const state = () => ({ planMode: "manual", serviceTypeId: "st", planId, planTitle: planId, pcoConfigured: true });
  const answer = (path: string, body: { id?: string } | null): unknown => {
    if (path === "/api/state") return state();
    if (path === "/api/service-types") return [{ id: "st", name: "Weekend" }];
    if (path.startsWith("/api/plans?")) return PLANS;
    if (path === "/api/integrations") return { descriptors: [], states: [] };
    if (path === "/api/plan/next") planId = "p2";
    else if (path === "/api/plan") planId = body?.id ?? null;
    else throw new Error(`unexpected ${path}`);
    return state();
  };
  const dom = new JSDOM(HTML, {
    runScripts: "dangerously",
    url: "http://127.0.0.1/",
    beforeParse(window) {
      window.alert = (m: string) => void alerts.push(m);
      window.setInterval = ((fn: () => void) => ((poll = fn), 0)) as unknown as typeof window.setInterval;
      window.fetch = (async (path: string, init?: { body?: string }) => {
        if (path === "/api/plan" && refusePick) return { ok: false, status: 409, json: async () => ({ error: "no" }) };
        const reply = answer(path, init?.body ? JSON.parse(init.body) : null);
        return { ok: true, status: 200, json: async () => reply };
      }) as unknown as typeof window.fetch;
    },
  });
  t.after(() => dom.window.close());
  const doc = dom.window.document;
  const select = doc.getElementById("plan-select") as HTMLSelectElement;
  await settle();
  await settle();
  return {
    alerts,
    shown: () => select.selectedOptions[0]?.textContent,
    next: async () => {
      doc.getElementById("btn-next")!.click();
      await settle();
    },
    choose: async (id: string) => {
      select.value = id;
      select.dispatchEvent(new dom.window.Event("change"));
      await settle();
    },
    /** Choose without sending: what the dropdown holds while a pick is on its way. */
    hold: (id: string) => void (select.value = id),
    poll: async () => {
      poll();
      await settle();
    },
    follow: (id: string | null) => void (planId = id),
    refuse: () => void (refusePick = true),
  };
}

describe("the control page's plan dropdown", () => {
  test("names the new plan after Next Plan", async (t) => {
    const page = await openPage(t);
    assert.equal(page.shown(), "Sunday One");
    await page.next();
    assert.equal(page.shown(), "Sunday Two");
  });

  test("follows a plan changed somewhere else, and one that is not in its list", async (t) => {
    const page = await openPage(t);
    page.follow("p2");
    await page.poll();
    assert.equal(page.shown(), "Sunday Two");
    page.follow("p9");
    await page.poll();
    assert.equal(page.shown(), "— pick a plan —");
  });

  test("a poll answered while a pick is on its way does not put the old plan back", async (t) => {
    const page = await openPage(t);
    page.hold("p2");
    await page.poll();
    assert.equal(page.shown(), "Sunday Two");
  });

  test("goes back to the followed plan when a pick is refused", async (t) => {
    const page = await openPage(t);
    page.refuse();
    await page.choose("p2");
    assert.deepEqual(page.alerts, ["Error: no"]);
    assert.equal(page.shown(), "Sunday One");
  });
});
