// host-names-card.test.tsx — the Host names card's add field, through the real
// component with the network stood in for. A refused add (a full list, or a page opened
// by a name not on the list) once cleared what the operator typed along with
// the toast that said why. NOTHING BELOW PASSES A DOM NODE AS AN ASSERT
// OPERAND: see advanced-section-writes.test.tsx.
//
// Every name below is INVENTED. This is a public repository.

import { strict as assert } from "node:assert";
import { after, afterEach, beforeEach, test } from "node:test";

import { eventually, installRenderDom, unmountAndTeardown, mountInAct } from "../../test-dom.js";
import { fakeNetwork, ok, reply } from "@main/services/fixtures/fake-network";

// Opened by a listed name, as an operator on the LAN would: the remove
// confirmation says so when that is the name being removed.
const PAGE_NAME = "stage.example.org";
const teardown = installRenderDom({ url: `http://${PAGE_NAME}:8788/` });

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { HostNamesCard } = await import("./host-names-card.js");
const { ConfirmHost, TooltipProvider, Toaster } = await import("../../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const VIEW = { enforce: false, automatic: [], accepted: [], waiting: [], dismissed: [] };
const seen = (name: string, firstSeen: string, lastSeen: string, count = 3) => ({ name, firstSeen, lastSeen, count, lastFrom: "10.0.0.7", client: "Chrome" });

let mountedClient: InstanceType<typeof QueryClient> | null = null;

/** What the card's read of the host names and its writes answer; each test sets them. */
let readAnswer: () => unknown = () => VIEW;
let writeAnswer: () => unknown = () => VIEW;
const net = fakeNetwork({
  "GET /api/security/host-names": () => readAnswer(),
  "POST /api/security/host-names": () => writeAnswer(),
});
/** Every POST to the host names route, as the body it carried. */
const posted = () => net.sent("POST /api/security/host-names").map((r) => r.body);
beforeEach(() => {
  net.requests.length = 0;
});

async function mount(addAnswer: () => unknown, view: Record<string, unknown> = VIEW) {
  writeAnswer = addAnswer;
  readAnswer = () => view;
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } });
  mountedClient = queryClient;
  await mountInAct(render, 
    React.createElement(
      QueryClientProvider,
      { client: queryClient },
      React.createElement(TooltipProvider, null, React.createElement(HostNamesCard), React.createElement(Toaster), React.createElement(ConfirmHost)),
    ),
  );
}

async function addName(name: string): Promise<HTMLInputElement> {
  const input = (await screen.findByLabelText("Add a host name")) as HTMLInputElement;
  await eventually(() => assert.equal(input.disabled, false));
  fireEvent.change(input, { target: { value: name } });
  fireEvent.click(screen.getByRole("button", { name: "Add" }));
  return input;
}

test("a refused add keeps what was typed, and says why", async () => {
  await mount(() => reply(400, { error: "The list is full (200 names); remove one first." }));
  const input = await addName("stage.example.org");
  await eventually(() => assert.ok((document.body.textContent ?? "").includes("The list is full"), "no toast said why"));
  assert.equal(input.value, "stage.example.org");
});

test("control: an add the server takes clears the field", async () => {
  await mount(() => ok({ ...VIEW, accepted: [{ name: "stage.example.org", source: "added", at: "" }] }));
  const input = await addName("stage.example.org");
  await eventually(() => assert.equal(input.value, ""));
});

// Turning refusal on is a confirmation. The server takes exactly the names sent,
// so what these assert is what the operator's ticks put on the wire.

const CONFIRM_VIEW = {
  ...VIEW,
  automatic: [{ name: "stage-box.example.org", source: "public-address" }],
  accepted: [
    { name: "ha.example.org", source: "added", at: "2026-10-01T00:00:00Z" },
    { name: "old-panel.example.org", source: "accepted", at: "2026-10-02T00:00:00Z" },
  ],
  waiting: [
    seen("tablet.example.org", "2026-10-03T10:00:00Z", "2026-10-20T10:00:00Z", 12),
    seen("rebind-7f3a.attacker.example", "2026-10-05T10:00:00Z", "2026-10-21T10:00:00Z", 2),
  ],
};

const recordPosts = (answer: () => unknown = () => ok({ ...CONFIRM_VIEW, enforce: true }), view: Record<string, unknown> = CONFIRM_VIEW) => mount(answer, view);

async function openConfirm() {
  const toggle = await screen.findByRole("switch", { name: "Refuse names not on the list" });
  await eventually(() => assert.equal((toggle as HTMLButtonElement).disabled, false));
  fireEvent.click(toggle);
  await screen.findByRole("dialog");
}

const keep = (name: string) => screen.getByRole("checkbox", { name: `Keep ${name}` }) as HTMLButtonElement;
const ticked = (name: string) => keep(name).getAttribute("aria-checked") === "true";

test("turning refusal on lists every candidate with first and last seen, and sends nothing yet", async () => {
  await recordPosts();
  await openConfirm();
  for (const name of ["ha.example.org", "old-panel.example.org", "tablet.example.org", "rebind-7f3a.attacker.example", "stage-box.example.org"]) {
    assert.ok(screen.getAllByText(name).length > 0, `${name} is not offered`);
  }
  const dialogText = document.querySelector("[role=dialog]")?.textContent ?? "";
  assert.match(dialogText, /First seen/);
  assert.match(dialogText, /last seen/);
  assert.deepEqual(posted(), [], "the switch alone posted a change");
});

test("listed names start ticked, the Public address is ticked and fixed, waiting names start unticked", async () => {
  await recordPosts();
  await openConfirm();
  assert.equal(ticked("ha.example.org"), true);
  assert.equal(ticked("old-panel.example.org"), true);
  assert.equal(ticked("stage-box.example.org"), true);
  assert.equal(keep("stage-box.example.org").disabled, true);
  assert.equal(ticked("tablet.example.org"), false);
  assert.equal(ticked("rebind-7f3a.attacker.example"), false);
});

test("confirm posts exactly the ticked names: the defaults, then a waiting one added and a listed one dropped", async () => {
  await recordPosts();
  await openConfirm();
  fireEvent.click(keep("tablet.example.org"));
  fireEvent.click(keep("old-panel.example.org"));
  fireEvent.click(screen.getByRole("button", { name: "Turn on refusal" }));
  await eventually(() => assert.equal(posted().length, 1));
  assert.deepEqual(posted()[0], { enforce: true, names: ["ha.example.org", "tablet.example.org"] });
});

test("confirm with the defaults alone never sends a waiting name", async () => {
  await recordPosts();
  await openConfirm();
  fireEvent.click(screen.getByRole("button", { name: "Turn on refusal" }));
  await eventually(() => assert.equal(posted().length, 1));
  assert.deepEqual(posted()[0], { enforce: true, names: ["ha.example.org", "old-panel.example.org"] });
});

test("cancel closes the dialog and changes nothing", async () => {
  await recordPosts();
  await openConfirm();
  fireEvent.click(keep("tablet.example.org"));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await eventually(() => assert.equal(document.querySelector("[role=dialog]") === null, true));
  assert.deepEqual(posted(), []);
  const toggle = screen.getByRole("switch", { name: "Refuse names not on the list" });
  assert.equal(toggle.getAttribute("aria-checked"), "false");
});

test("a refusal from the server keeps the dialog open and says why", async () => {
  await recordPosts(() => reply(409, { error: 'You are using this server as "ha.example.org": keep it on the list, or turning refusal on would lock you out.' }));
  await openConfirm();
  fireEvent.click(screen.getByRole("button", { name: "Turn on refusal" }));
  await eventually(() => assert.ok((document.body.textContent ?? "").includes("lock you out"), "no toast said why"));
  assert.equal(document.querySelector("[role=dialog]") !== null, true);
});

test("turning refusal off posts at once, with no confirmation", async () => {
  await recordPosts(() => ok(VIEW), { ...CONFIRM_VIEW, enforce: true });
  const toggle = await screen.findByRole("switch", { name: "Refuse names not on the list" });
  await eventually(() => assert.equal((toggle as HTMLButtonElement).disabled, false));
  fireEvent.click(toggle);
  await eventually(() => assert.deepEqual(posted(), [{ enforce: false }]));
  assert.equal(document.querySelector("[role=dialog]") === null, true);
});

test("a name that left the card's lists while the dialog was open is not sent", async () => {
  const live = { ...CONFIRM_VIEW, accepted: [...CONFIRM_VIEW.accepted], waiting: [...CONFIRM_VIEW.waiting] };
  await recordPosts(undefined, live);
  await openConfirm();
  fireEvent.click(keep("tablet.example.org"));
  assert.equal(ticked("tablet.example.org"), true);
  live.waiting = live.waiting.filter((w) => w.name !== "tablet.example.org");
  live.accepted = live.accepted.filter((a) => a.name !== "old-panel.example.org");
  void mountedClient?.invalidateQueries({ queryKey: ["security:host-names"] });
  await eventually(() => assert.equal(screen.queryByRole("checkbox", { name: "Keep tablet.example.org" }) === null, true, "the card still offers the name"));
  fireEvent.click(screen.getByRole("button", { name: "Turn on refusal" }));
  await eventually(() => assert.equal(posted().length, 1));
  assert.deepEqual(posted()[0], { enforce: true, names: ["ha.example.org"] });
});

// Removing a name confirms first, and says plainly when it is the name this page
// was opened by. The server refuses that one while refusal is on (a 409); the
// card's job is that nothing is removed on one click.

const LISTED_VIEW = {
  ...VIEW,
  accepted: [
    { name: PAGE_NAME, source: "added", at: "2026-10-01T00:00:00Z" },
    { name: "ha.example.org", source: "added", at: "2026-10-01T00:00:00Z" },
  ],
};

async function pressRemove(name: string): Promise<string> {
  const button = (await screen.findByRole("button", { name: `Remove ${name}` })) as HTMLButtonElement;
  await eventually(() => assert.equal(button.disabled, false));
  fireEvent.click(button);
  const dialog = await screen.findByRole("alertdialog");
  return dialog.textContent ?? "";
}

test("Remove asks first: nothing is sent until confirmed, then exactly that name", async () => {
  await recordPosts(() => ok(VIEW), LISTED_VIEW);
  const text = await pressRemove("ha.example.org");
  assert.match(text, /Remove ha\.example\.org\?/);
  assert.deepEqual(posted(), [], "Remove posted before the confirmation");
  fireEvent.click(screen.getByRole("button", { name: "Remove" }));
  await eventually(() => assert.deepEqual(posted(), [{ remove: "ha.example.org" }]));
});

test("cancelling the remove confirmation sends nothing", async () => {
  await recordPosts(() => ok(VIEW), LISTED_VIEW);
  await pressRemove("ha.example.org");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await eventually(() => assert.equal(screen.queryByRole("alertdialog") === null, true));
  assert.deepEqual(posted(), []);
});

test("with refusal on, removing the name in use warns it would lock this page out", async () => {
  await recordPosts(() => ok(VIEW), { ...LISTED_VIEW, enforce: true });
  const text = await pressRemove(PAGE_NAME);
  assert.match(text, /You are using this name/);
  assert.match(text, /lock this page out/);
});

test("with refusal off, removing the name in use still says it is the one in use", async () => {
  await recordPosts(() => ok(VIEW), LISTED_VIEW);
  assert.match(await pressRemove(PAGE_NAME), /You are using this name/);
});

test("removing the name in use that the Public address also answers for does not claim a lockout", async () => {
  const view = { ...LISTED_VIEW, enforce: true, automatic: [{ name: PAGE_NAME, source: "public-address" }] };
  await recordPosts(() => ok(VIEW), view);
  const text = await pressRemove(PAGE_NAME);
  assert.match(text, /You are using this name/);
  assert.doesNotMatch(text, /lock this page out/);
});

test("control: removing another name does not claim it is in use", async () => {
  await recordPosts(() => ok(VIEW), { ...LISTED_VIEW, enforce: true });
  assert.doesNotMatch(await pressRemove("ha.example.org"), /You are using this name/);
});

// The badge and the switch report the server's setting, never a default: an
// install that may be refusing must not read "Warn only" while the read is out
// or after it failed.

async function mountReading(answer: () => unknown) {
  readAnswer = answer;
  const queryClient = new QueryClient({ defaultOptions: { queries: { gcTime: 0, retry: false } } });
  await mountInAct(render,
    React.createElement(QueryClientProvider, { client: queryClient }, React.createElement(TooltipProvider, null, React.createElement(HostNamesCard))),
  );
}

const cardText = () => document.querySelector(".su-card")?.textContent ?? "";
const noSwitch = () => screen.queryByRole("switch", { name: "Refuse names not on the list" }) === null;

test("while the setting is being read, the card says so and guesses nothing", async () => {
  await mountReading(() => new Promise(() => {}));
  await eventually(() => assert.match(cardText(), /Reading/));
  assert.doesNotMatch(cardText(), /Warn only|Refusing other names|Off: other names/);
  assert.equal(noSwitch(), true, "a switch shows a position nobody read");
});

test("when the read failed, the card says the setting is not known", async () => {
  await mountReading(() => reply(500, { error: "The disk is full." }));
  await eventually(() => assert.match(cardText(), /Could not read the host names/));
  assert.match(cardText(), /Not known/);
  assert.doesNotMatch(cardText(), /Warn only|Refusing other names|Off: other names/);
  assert.equal(noSwitch(), true, "a switch shows a position nobody read");
});

test("control: once read, the badge says what the server said", async () => {
  for (const [enforce, label] of [[false, "Warn only"], [true, "Refusing other names"]] as const) {
    await mountReading(() => ok({ ...VIEW, enforce }));
    await eventually(() => assert.match(cardText(), new RegExp(label)));
    assert.equal(noSwitch(), false);
    cleanup();
  }
});
