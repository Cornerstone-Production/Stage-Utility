// A read the Automation page could not make says so; it is never drawn as an empty setup.
//
// The page reads the registry (what triggers and actions exist) and the rules (and the
// Simulate / Disarm switches). Both used to ignore their failure: the registry's drew a header
// over a blank panel on every tab, and the rules' drew "No commands yet" and "No automatic rules
// yet" as if the install held none, over Simulate switched ON and a note saying so. The Activity
// log and the Access tokens did the same with "Nothing yet" and "0 tokens".
//
// Driven through the real page and the real api.ts client; only `fetch` is stubbed, and a URL
// the stub does not know throws. Every name below is INVENTED. NOTHING BELOW PASSES A DOM NODE
// AS AN ASSERT OPERAND (see test-dom.ts).
//
// NOT unit-tested here: that the spinner turns and the Retry button sits under its reason with
// the right spacing (jsdom loads no stylesheet), checked in a browser.

import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle } from "../../test-dom.js";
import { FakeEventSource } from "../../test-fixtures/fake-event-source.js";
import { ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";
import { rule } from "../../test-fixtures/automation-rules.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

const { render, cleanup, fireEvent, screen } = await import("@testing-library/react");
const React = (await import("react")).default;
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { TooltipProvider } = await import("../../components/ui/tooltip-provider.js");
const { AutomationSection } = await import("./automation-section.js");

const REGISTRY = { triggers: [], conditions: [], actions: [] };
const RULES = { rules: [rule({ id: "r1", name: "Lights down" })], settings: { simulate: false, disarmed: false } };

/** How each read answers: a body, "fails" (a 500 with a reason), or "pending" (never). */
type Answer = unknown | "fails" | "pending";
const FAIL_REASON = "the server could not read automation.json";
let answers: { registry: Answer; rules: Answer; log: Answer; tokens: Answer };
let unexpected: string[] = [];
let stub: ReturnType<typeof stubFetchWithLog>;

function answerWith(a: Answer, name: string) {
  if (a === "pending") return new Promise(() => {});
  if (a === "fails") return reply(500, { error: `${name}: ${FAIL_REASON}` });
  return ok(a);
}

let client: InstanceType<typeof QueryClient> | null = null;
async function mount(tab: string) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  render(
    React.createElement(
      QueryClientProvider,
      { client },
      React.createElement(TooltipProvider, null, React.createElement(AutomationSection, { tab })),
    ),
  );
  await settle({ turns: 6, ms: 20 });
}

let settingsSent: unknown[] = [];

beforeEach(async () => {
  answers = { registry: REGISTRY, rules: RULES, log: { entries: [] }, tokens: { tokens: [] } };
  unexpected = [];
  await resetClientCaches();
  settingsSent = [];
  stub = stubFetchWithLog((url, init) => {
    const path = url.split("?")[0]!;
    if (path === "/api/automation/registry") return answerWith(answers.registry, "registry");
    if (path === "/api/automation/rules") return answerWith(answers.rules, "rules");
    if (path === "/api/automation/settings" && init?.method === "POST") {
      settingsSent.push(JSON.parse(String(init.body)));
      return ok({});
    }
    if (path === "/api/automation/log") return answerWith(answers.log, "log");
    if (path === "/api/cues/tokens") return answerWith(answers.tokens, "tokens");
    // Reads the page makes for its editors and pickers, which these tests do not look at.
    if (path === "/api/rosstalk/targets") return ok({ targets: [] });
    if (path === "/api/rosstalk/commands") return ok([]);
    if (path === "/api/automation/plan-items") return ok({ items: [] });
    if (path === "/api/cues/usage") return ok({ usage: {} });
    if (path === "/api/automation/propresenter-instances") return ok({ instances: [] });
    if (path === "/api/automation/propresenter-macros") return ok({ macros: [] });
    if (path === "/api/osc/targets") return ok({ targets: [] });
    if (path === "/api/messaging") return ok({});
    if (path === "/api/state") return ok({});
    if (path === "/api/integrations") return ok({});
    if (path === "/api/events/subscribe") return ok({});
    unexpected.push(path);
    throw new Error(`unexpected request ${path}`);
  });
});
afterEach(async () => {
  cleanup();
  client?.clear();
  stub.restore();
  await settle();
});
after(async () => {
  cleanup();
  await settle();
  teardown();
});

const text = () => document.body.textContent ?? "";
const retry = () => screen.queryByRole("button", { name: "Retry" });
const hasEmptyMessage = () => document.querySelector("[data-empty]") !== null;
const tabBody = (tab: string) => document.querySelector(`[data-automation-tab="${tab}"]`);

describe("while the reads are out", () => {
  for (const tab of ["commands", "rules", "search"]) {
    test(`${tab}: a spinner, not an empty list`, async () => {
      answers.registry = "pending";
      await mount(tab);
      assert.equal(document.querySelector(".animate-spin") !== null, true, "no spinner while the registry is out");
      assert.equal(hasEmptyMessage(), false, "a read still out is drawn as an empty setup");
      assert.equal(tabBody(tab) === null, true, "the tab's body is drawn before its reads answered");
    });
  }

  test("Simulate is off and the note is not written until the rules are read", async () => {
    answers.rules = "pending";
    await mount("commands");
    assert.equal(screen.getByLabelText("Simulate mode").hasAttribute("disabled"), true, "Simulate is live over an unread value");
    assert.equal(document.querySelector("[data-automation-note]") === null, true, "a mode is stated before it is read");
  });
});

describe("the registry could not be read", () => {
  for (const tab of ["commands", "rules", "search"]) {
    test(`${tab}: says so with the reason and a Retry, and is not empty`, async () => {
      answers.registry = "fails";
      await mount(tab);
      assert.match(text(), /Couldn’t load the automation registry\./);
      assert.match(text(), new RegExp(FAIL_REASON));
      assert.equal(retry() !== null, true, "no Retry");
      assert.equal(hasEmptyMessage(), false, "a failed read is drawn as an empty setup");
    });
  }

  test("activity and access read neither and still work", async () => {
    answers.registry = "fails";
    await mount("activity");
    assert.match(text(), /0 recent/);
    cleanup();
    await mount("access");
    assert.match(text(), /Calling commands/);
  });

  test("Retry reads it again and the list comes up", async () => {
    answers.registry = "fails";
    await mount("commands");
    answers.registry = REGISTRY;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await eventually(() => assert.equal(tabBody("commands") !== null, true, "Retry did not bring the tab up"));
  });

  test("it reaches /log once", async () => {
    answers.registry = "fails";
    await mount("commands");
    const lines = stub.logs.filter((l) => /automation registry/.test(l.message));
    assert.equal(lines.length, 1, `${lines.length} lines: ${JSON.stringify(stub.logs)}`);
    assert.equal(lines[0]!.tag, "automation");
  });
});

describe("the rules could not be read", () => {
  for (const tab of ["commands", "rules", "search"]) {
    test(`${tab}: says so, and does not say there are none`, async () => {
      answers.rules = "fails";
      await mount(tab);
      assert.match(text(), /Couldn’t load the automation rules\./);
      assert.match(text(), new RegExp(FAIL_REASON));
      assert.equal(retry() !== null, true, "no Retry");
      assert.equal(hasEmptyMessage(), false, "a failed read is drawn as no rules");
      assert.doesNotMatch(text(), /No commands yet|No automatic rules yet/);
    });
  }

  test("Disarm all still disarms: it is the stop, whatever the mode is", async () => {
    answers.rules = "fails";
    await mount("commands");
    fireEvent.click(screen.getByRole("button", { name: /Disarm all/ }));
    await settle();
    assert.deepEqual(settingsSent, [{ disarmed: true }]);
  });

  test("the header does not claim a mode, and no tab claims a count of nothing", async () => {
    answers.rules = "fails";
    await mount("commands");
    assert.equal(screen.getByLabelText("Simulate mode").hasAttribute("disabled"), true);
    assert.equal(document.querySelector("[data-automation-note]") === null, true, "a mode is stated over a failed read");
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent ?? "");
    assert.deepEqual(
      tabs.filter((t) => /\d/.test(t)),
      [],
      "a tab counts what was never read",
    );
  });

  test("it reaches /log once", async () => {
    answers.rules = "fails";
    await mount("rules");
    const lines = stub.logs.filter((l) => /automation rules/.test(l.message));
    assert.equal(lines.length, 1, `${lines.length} lines: ${JSON.stringify(stub.logs)}`);
    assert.equal(lines[0]!.tag, "automation");
  });

  test("Retry reads again and the list comes up", async () => {
    answers.rules = "fails";
    await mount("commands");
    answers.rules = RULES;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await eventually(() => assert.equal(tabBody("commands") !== null, true, "Retry did not bring the tab up"));
    assert.equal(retry() === null, true);
    assert.equal(screen.getByLabelText("Simulate mode").hasAttribute("disabled"), false);
    assert.deepEqual(unexpected, []);
  });
});

describe("a list already read, when a later read is out or fails", () => {
  const readAgain = async (key: string) => {
    void client!.invalidateQueries({ queryKey: [key] });
    await settle({ turns: 6, ms: 20 });
  };

  for (const how of ["pending", "fails"]) {
    test(`the rules stay on screen (${how})`, async () => {
      await mount("rules");
      answers.rules = how;
      await readAgain("automation:rules");
      assert.equal(tabBody("rules") !== null, true, "the rules went away");
      assert.equal(retry() === null, true, "a failure replaced the rules");
    });

    test(`the Activity log stays on screen (${how})`, async () => {
      await mount("activity");
      answers.log = how;
      await readAgain("automation:log");
      assert.match(text(), /0 recent/, "the log went away");
      assert.equal(retry() === null, true, "a failure replaced the log");
    });
  }
});

describe("Cmd-F while the page is still loading", () => {
  const cmdF = () => fireEvent.keyDown(document.body, { key: "f", ctrlKey: true, metaKey: true });
  const focused = () => document.activeElement?.tagName;

  test("the cursor is in the Search box once there is one", async () => {
    answers.rules = "fails";
    await mount("commands");
    cmdF();
    await settle();
    assert.equal(tabBody("search") === null, true, "precondition: Search is drawn before the rules are read");
    answers.rules = RULES;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await eventually(() => assert.equal(tabBody("search") !== null, true));
    assert.equal(focused(), "INPUT", "the cursor is not in the Search box");
  });

  test("a tab opened since then keeps the cursor out of it", async () => {
    answers.rules = "fails";
    await mount("commands");
    cmdF();
    await settle();
    fireEvent.click(screen.getByRole("tab", { name: /Rules/ }));
    answers.rules = RULES;
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await eventually(() => assert.equal(tabBody("rules") !== null, true));
    screen.getByRole("tab", { name: /Rules/ }).focus();
    fireEvent.keyDown(document.activeElement!, { key: "End" }); // the arrow keys' move, which leaves focus on the strip
    await settle();
    assert.notEqual(focused(), "INPUT", "the strip lost focus to the Search box");
  });
});

describe("the Activity log and the Access tokens", () => {
  test("a failed log read and a failed token read are each on /log", async () => {
    answers.log = "fails";
    answers.tokens = "fails";
    await mount("activity");
    cleanup();
    await mount("access");
    for (const [tag, what] of [["automation", /the activity log/], ["companion", /the access tokens/]] as const) {
      assert.equal(stub.logs.filter((l) => l.tag === tag && what.test(l.message)).length, 1, JSON.stringify(stub.logs));
    }
  });

  test("a failed log read is not 'Nothing yet', and Retry brings it up", async () => {
    answers.log = "fails";
    await mount("activity");
    assert.match(text(), /Couldn’t load the activity log\./);
    assert.doesNotMatch(text(), /Nothing yet|0 recent/);
    answers.log = { entries: [] };
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await eventually(() => assert.match(text(), /0 recent/));
  });

  test("a failed token read is not '0 tokens', and Retry brings it up", async () => {
    answers.tokens = "fails";
    await mount("access");
    assert.match(text(), /Couldn’t load the access tokens\./);
    assert.doesNotMatch(text(), /0 tokens/);
    answers.tokens = { tokens: [] };
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await eventually(() => assert.match(text(), /0 tokens/));
  });
});
