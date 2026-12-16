// inspector-reads.test.tsx — three inspector panels, when the list they offer
// fails to load.
//
//   people graph      `.catch(() => setServices([]))`: the Service picker
//                     offered only "Most recent", and labelled a chosen
//                     service "· not found", which says it was deleted
//   plan attachment   `r.ok ? r.json() : []`, and a catch that only marked the
//                     read finished: a Planning Center that did not answer read
//                     "No documents on the current plan"
//   RossTalk button   `.catch(() => {})` on both lists, which start empty: a
//                     configured button labelled its own target "· not found"
//
// Driven through the real components with a stubbed fetch. NOTHING BELOW PASSES
// A DOM NODE AS AN ASSERT OPERAND — node:assert inspects `actual` to build its
// failure message, and inspecting a live jsdom element does not finish in any
// useful time. Every query is coerced to a boolean or a string first.

import { strict as assert } from "node:assert";
import { after, afterEach, describe, mock, test } from "node:test";

import { eventually, installRenderDom, resetClientCaches, settle, unmountAndTeardown } from "../test-dom.js";
import { alerts, ok, reply, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, act, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { PeopleGraphInspector, PlanAttachmentConfig, RossTalkButtonConfig } = await import("./inspector.js");
const { formatCommand } = await import("@main/services/rosstalk-commands.js");
const { TooltipProvider } = await import("../components/ui/index.js");
const { toast } = await import("../components/ui/toast.js");

after(() => unmountAndTeardown(cleanup, teardown));
// The attachment picker reads the page's one stage state, which is cached for
// the whole page; the resets keep one case's state out of the next.
afterEach(async () => {
  cleanup();
  await resetClientCaches();
});

type Answer = { status: number; body: unknown } | "throw";

/** Answer `route` as given, every other read with an empty 200. */
function stubFetch(route: string, answer: Answer, others: (url: string) => unknown = () => ok({})) {
  return stubFetchWithLog((url) => {
    if (url.includes(route)) {
      if (answer === "throw") throw new TypeError("fetch failed");
      return reply(answer.status, answer.body);
    }
    return others(url);
  });
}

async function mount(el: React.ReactElement): Promise<void> {
  render(React.createElement(TooltipProvider, null, el));
  await settle();
  await settle();
}

const logged = (logs: { tag: string; message: string }[], re: RegExp) =>
  logs.some((l) => l.tag === "layout-editor" && re.test(l.message));

describe("the people graph's recorded-service picker", () => {
  const ROUTE = "/api/attendance/history";
  const CONFIG = { type: "people-graph", source: "recorded", recordedServiceKey: "st1:p1:t1" } as Extract<
    LayoutObjectConfig,
    { type: "people-graph" }
  >;
  const graph = () => React.createElement(PeopleGraphInspector, { c: CONFIG, onConfig: () => {} });

  test("a failed read says so, and never calls the chosen service 'not found'", async () => {
    const f = stubFetch(ROUTE, "throw");
    try {
      await mount(graph());
      await eventually(() => assert.match(alerts(), /Couldn't load the recorded services/i));
      assert.equal(!!screen.queryByText(/not found/i), false, "the chosen service was not deleted — the read failed");
      await eventually(() => assert.ok(logged(f.logs, /recorded services/i), `expected a [layout-editor] line — got ${JSON.stringify(f.logs)}`));
    } finally {
      f.restore();
    }
  });

  test("a slow failure from a read that no longer applies does not replace the picker", async () => {
    // Recorded, then Live, then Recorded again: the first read is still out,
    // and fails only after the second one has filled the picker.
    let failFirst: (e: Error) => void = () => {};
    let reads = 0;
    const f = stubFetchWithLog((url) => {
      if (!url.includes(ROUTE)) return ok({});
      reads += 1;
      if (reads === 1) return new Promise((_, reject) => { failFirst = reject; });
      return ok([{ serviceKey: "st1:p1:t1", startedAt: "2026-09-20T15:00:00.000Z", endedAt: "2026-09-20T16:15:00.000Z", serviceTypeName: "Weekend" }]);
    });
    try {
      const el = (source: "live" | "recorded") =>
        React.createElement(TooltipProvider, null, React.createElement(PeopleGraphInspector, { c: { ...CONFIG, source }, onConfig: () => {} }));
      const view = render(el("recorded"));
      await settle();
      view.rerender(el("live"));
      await settle();
      view.rerender(el("recorded"));
      await settle();
      await settle();
      await eventually(() => assert.equal(!!screen.queryByRole("option", { name: /Weekend/ }), true, "the second read filled the picker"));
      await act(async () => failFirst(new TypeError("fetch failed")));
      await settle();
      assert.equal(alerts(), "", "the first read no longer applies; its failure must not land");
      await eventually(() => assert.equal(!!screen.queryByRole("option", { name: /Weekend/ }), true));
    } finally {
      f.restore();
    }
  });

  test("a read that works after a failed one brings the picker back", async () => {
    // Recorded fails; Live, then Recorded again, reads the list.
    let reads = 0;
    const f = stubFetchWithLog((url) => {
      if (!url.includes(ROUTE)) return ok({});
      reads += 1;
      if (reads === 1) throw new TypeError("fetch failed");
      return ok([{ serviceKey: "st1:p1:t1", startedAt: "2026-09-20T15:00:00.000Z", endedAt: "2026-09-20T16:15:00.000Z", serviceTypeName: "Weekend" }]);
    });
    try {
      const el = (source: "live" | "recorded") =>
        React.createElement(TooltipProvider, null, React.createElement(PeopleGraphInspector, { c: { ...CONFIG, source }, onConfig: () => {} }));
      const view = render(el("recorded"));
      await settle();
      await settle();
      await eventually(() => assert.match(alerts(), /Couldn't load the recorded services/i));
      view.rerender(el("live"));
      await settle();
      view.rerender(el("recorded"));
      await settle();
      await settle();
      await eventually(() => assert.equal(alerts(), "", "the list loaded; the note must go with the failure"));
      await eventually(() => assert.equal(!!screen.queryByRole("option", { name: /Weekend/ }), true));
    } finally {
      f.restore();
    }
  });

  test("control: the list loads and the chosen service is offered by name", async () => {
    const f = stubFetch(ROUTE, {
      status: 200,
      body: [{ serviceKey: "st1:p1:t1", startedAt: "2026-09-20T15:00:00.000Z", endedAt: "2026-09-20T16:15:00.000Z", serviceTypeName: "Weekend" }],
    });
    try {
      await mount(graph());
      await eventually(() => assert.equal(!!screen.queryByRole("option", { name: /Weekend/ }), true));
      assert.equal(!!screen.queryByText(/not found/i), false);
      assert.equal(alerts(), "");
      assert.deepEqual(f.logs, []);
    } finally {
      f.restore();
    }
  });
});

describe("the RossTalk button's target and command pickers", () => {
  const TARGETS = "/api/rosstalk/targets";
  const CONFIG = { type: "rosstalk-button", targetId: "t1", commandId: "cut", params: {}, label: "Cut" } as Extract<
    LayoutObjectConfig,
    { type: "rosstalk-button" }
  >;
  const button = () => React.createElement(RossTalkButtonConfig, { c: CONFIG, onConfig: () => {} });

  const STUDIO = { status: 200, body: { targets: [{ id: "t1", name: "Studio", enabled: true, config: { family: "carbonite" }, connection: "connected", message: null }] } };
  /** Both reads answered: the targets as given, the commands as given or a
   *  catalogue holding the button's own command. */
  const stubRossTalk = (targets: Answer, commandsFail = false) =>
    stubFetch(TARGETS, targets, (url) => {
      if (!url.includes("/api/rosstalk/commands")) return ok({});
      if (commandsFail) throw new TypeError("fetch failed");
      return ok([{ id: "cut", label: "Cut", family: "carbonite", params: [] }]);
    });

  test("a failed read says so, and never calls the button's target 'not found'", async () => {
    const f = stubRossTalk("throw");
    try {
      await mount(button());
      await eventually(() => assert.match(alerts(), /Couldn't load the RossTalk targets/i));
      assert.equal(!!screen.queryByText(/not found/i), false, "the target was not deleted — the read failed");
      await eventually(() => assert.ok(logged(f.logs, /RossTalk targets/i), `expected a [layout-editor] line — got ${JSON.stringify(f.logs)}`));
    } finally {
      f.restore();
    }
  });

  test("a failed command read alone says so too, and never calls the button's command 'not found'", async () => {
    const f = stubRossTalk(STUDIO, true);
    try {
      await mount(button());
      await eventually(() => assert.match(alerts(), /Couldn't load the RossTalk commands/i));
      assert.equal(!!screen.queryByText(/not found/i), false, "the command was not deleted — the read failed");
      await eventually(() => assert.ok(logged(f.logs, /RossTalk commands/i), `expected a [layout-editor] line — got ${JSON.stringify(f.logs)}`));
    } finally {
      f.restore();
    }
  });

  test("control: the lists load, the target and its command are offered by name", async () => {
    const f = stubRossTalk(STUDIO);
    try {
      await mount(button());
      await eventually(() => assert.equal(!!screen.queryByRole("option", { name: /Studio/ }), true));
      await eventually(() => assert.equal(!!screen.queryByRole("option", { name: "Cut" }), true));
      assert.equal(!!screen.queryByText(/not found/i), false);
      assert.equal(alerts(), "");
      assert.deepEqual(f.logs, []);
    } finally {
      f.restore();
    }
  });

  // Picking a command used to leave params: {} — the number fields still
  // DISPLAYED their default (Number(value ?? p.min ?? 0)), so the operator saw
  // "Bank 1, Custom control 1" and pressed on the console expecting CC 1:01. The
  // stored rule carried no params at all, and formatCommand refused with
  // "Missing required parameter". Reverting the Command select's onChange back
  // to `params: {}` turns this red.
  test("picking a command seeds its number params, so the shown value is the stored value", async () => {
    const CC = {
      id: "cc",
      label: "Custom control",
      family: "carbonite",
      params: [
        { key: "bank", label: "Bank", type: "number", min: 1, max: 9 },
        { key: "cc", label: "Custom control", type: "number", min: 1, max: 99, pad: 2 },
      ],
    };
    const f = stubFetch(TARGETS, STUDIO, (url) => (url.includes("/api/rosstalk/commands") ? ok([CC]) : ok({})));
    let last: Record<string, string | number> | null = null;
    type RossTalkButtonC = Extract<LayoutObjectConfig, { type: "rosstalk-button" }>;
    try {
      function Wrapper() {
        const [c, setC] = React.useState<RossTalkButtonC>({ ...CONFIG, commandId: null, params: {} });
        return React.createElement(RossTalkButtonConfig, {
          c,
          onConfig: (next: LayoutObjectConfig) => {
            const rossTalk = next as RossTalkButtonC;
            last = rossTalk.params;
            setC(rossTalk);
          },
        });
      }
      await mount(React.createElement(Wrapper));
      const commandSelect = [...document.querySelectorAll("select")].find((s) =>
        [...s.options].some((o) => o.value === "cc"),
      )!;
      await act(async () => {
        fireEvent.change(commandSelect, { target: { value: "cc" } });
      });
      await settle();

      assert.deepEqual(last, { bank: 1, cc: 1 }, `picking Custom control must seed its number params, got ${JSON.stringify(last)}`);
      assert.equal(
        formatCommand("cc", last ?? {}),
        "CC 1:01",
        "the seeded params must be enough to press — not refuse as missing",
      );
    } finally {
      f.restore();
    }
  });
});

describe("the plan attachment's file picker", () => {
  const ROUTE = "/api/pco/attachments";
  const NO_DOCUMENTS = /No documents on the current plan/i;
  /** The stage state, saying whether Planning Center is connected. */
  const stateSays = (pcoConfigured: boolean) => (url: string) =>
    url.includes("/api/state") ? ok({ pcoConfigured }) : ok({});
  const attachment = () =>
    React.createElement(PlanAttachmentConfig, {
      c: { type: "plan-attachment", match: "stage plot" } as Extract<LayoutObjectConfig, { type: "plan-attachment" }>,
      onConfig: () => {},
      o: { id: "o1", x: 0, y: 0, w: 0.5, h: 0.5 } as LayoutObject,
      canvas: { width: 1920, height: 1080, background: null },
      onGeom: () => {},
    });

  test("a read that throws says so, not 'No documents on the current plan'", async () => {
    const f = stubFetch(ROUTE, "throw", stateSays(true));
    try {
      await mount(attachment());
      await eventually(() => assert.match(alerts(), /Couldn't load the current plan's files/i));
      assert.equal(!!screen.queryByText(NO_DOCUMENTS), false);
      await eventually(() => assert.ok(logged(f.logs, /plan's files/i), `expected a [layout-editor] line — got ${JSON.stringify(f.logs)}`));
    } finally {
      f.restore();
    }
  });

  test("a 502 is a failure too, and the server's reason reaches the log", async () => {
    const f = stubFetch(ROUTE, { status: 502, body: { error: "Planning Center did not answer" } }, stateSays(true));
    try {
      await mount(attachment());
      await eventually(() => assert.match(alerts(), /Couldn't load the current plan's files/i));
      assert.equal(!!screen.queryByText(NO_DOCUMENTS), false);
      await eventually(() => assert.ok(
        logged(f.logs, /Planning Center did not answer/),
        `expected the server's reason on the [layout-editor] line — got ${JSON.stringify(f.logs)}`,
      ));
    } finally {
      f.restore();
    }
  });

  test("the read is bounded: a Planning Center that never answers must not leave the picker waiting for ever", async () => {
    let signal: AbortSignal | null | undefined;
    const f = stubFetchWithLog((url, init) => {
      if (url.includes(ROUTE)) {
        signal = init?.signal;
        return ok([]);
      }
      return stateSays(true)(url);
    });
    try {
      await mount(attachment());
      await eventually(() => assert.ok(signal instanceof AbortSignal, "the attachments read carried no abort signal, so a stall never ends"));
    } finally {
      f.restore();
    }
  });

  test("Planning Center not connected says to connect it: no read, no alert, and no claim about the plan", async () => {
    const asked: string[] = [];
    const f = stubFetchWithLog((url) => {
      asked.push(url);
      return url.includes(ROUTE) ? ok([]) : stateSays(false)(url);
    });
    try {
      await mount(attachment());
      await eventually(() => assert.equal(!!screen.queryByText(/Connect Planning Center to pick from the current plan/i), true));
      assert.equal(!!screen.queryByText(NO_DOCUMENTS), false, "there is no plan to have no documents");
      assert.equal(alerts(), "");
      assert.deepEqual(f.logs, []);
      assert.equal(asked.some((u) => u.includes(ROUTE)), false, "without Planning Center there is no current plan to ask");
    } finally {
      f.restore();
    }
  });

  test("control: a plan with no documents still says so, with no alert", async () => {
    const f = stubFetch(ROUTE, { status: 200, body: [] }, stateSays(true));
    try {
      await mount(attachment());
      await eventually(() => assert.equal(!!screen.queryByText(NO_DOCUMENTS), true));
      assert.equal(alerts(), "");
      assert.deepEqual(f.logs, []);
    } finally {
      f.restore();
    }
  });
});

describe("a RossTalk number param is a whole number", () => {
  test("one Increase from 1 stores 2, and a typed 1.5 is stored whole", async () => {
    const CC = {
      id: "cc",
      label: "Custom control",
      family: "carbonite",
      params: [{ key: "bank", label: "Bank", type: "number", min: 1, max: 9 }],
    };
    const f = stubFetch("/api/rosstalk/targets", { status: 200, body: { targets: [] } }, (url) =>
      url.includes("/api/rosstalk/commands") ? ok([CC]) : ok({}),
    );
    let last: Record<string, string | number> | null = null;
    type RossTalkButtonC = Extract<LayoutObjectConfig, { type: "rosstalk-button" }>;
    try {
      function Wrapper() {
        const [c, setC] = React.useState<RossTalkButtonC>({
          type: "rosstalk-button", targetId: "t1", commandId: "cc", params: { bank: 1 }, label: "x",
        } as RossTalkButtonC);
        return React.createElement(RossTalkButtonConfig, {
          c,
          onConfig: (next: LayoutObjectConfig) => {
            last = (next as RossTalkButtonC).params;
            setC(next as RossTalkButtonC);
          },
        });
      }
      await mount(React.createElement(Wrapper));
      await eventually(() => assert.ok(screen.getByLabelText("Bank")));
      // The stepper steps on pointerdown (number-input.tsx), not on click.
      const inc = screen.getByRole("button", { name: "Increase" });
      fireEvent.pointerDown(inc, { pointerId: 1, isPrimary: true });
      fireEvent.pointerUp(inc, { pointerId: 1, isPrimary: true });
      await settle();
      assert.deepEqual(last, { bank: 2 }, `one Increase from 1 must give 2, got ${JSON.stringify(last)}`);
      fireEvent.change(screen.getByLabelText("Bank"), { target: { value: "3.5" } });
      await settle();
      assert.equal(Number.isInteger((last as Record<string, number> | null)?.bank), true, `a typed 3.5 must be stored whole, got ${JSON.stringify(last)}`);
    } finally {
      f.restore();
    }
  });
});

describe("the Plan file inspector's Fit box to file", () => {
  const attachment = () =>
    React.createElement(PlanAttachmentConfig, {
      c: { type: "plan-attachment", match: "stage plot" } as Extract<LayoutObjectConfig, { type: "plan-attachment" }>,
      onConfig: () => {},
      o: { id: "o1", x: 0, y: 0, w: 0.5, h: 0.5 } as LayoutObject,
      canvas: { width: 1920, height: 1080, background: null },
      onGeom: () => {},
    });
  const click = async () => {
    fireEvent.click(screen.getByRole("button", { name: /Fit box to file/ }));
    await settle();
    await settle();
  };

  async function fitWith(status: number) {
    const asked: string[] = [];
    const caches: Array<RequestCache | undefined> = [];
    const errors: string[] = [];
    mock.method(toast, "error", (m: string) => { errors.push(m); });
    let stateRead = false;
    const f = stubFetchWithLog((url, init) => {
      if (url.includes("/api/pco/attachment?")) { asked.push(url); caches.push(init?.cache); return reply(status, ""); }
      if (url.includes("/api/pco/attachments")) return ok([]);
      if (url.includes("/api/state")) {
        const res = ok({ pcoConfigured: true, planId: "p9" });
        return { ...res, json: async () => ((stateRead = true), res.json()), text: async () => ((stateRead = true), res.text()) };
      }
      return ok({});
    });
    try {
      await mount(attachment());
      // The active plan id the request must carry is on the stage state; pressing
      // Fit before it has landed asks for no plan at all.
      await eventually(() => assert.ok(stateRead, "the stage state was never read"));
      await settle();
      await click();
      // The notice follows the request's answer; the mocks must outlive it.
      await eventually(() => assert.ok(errors.length > 0, "the failed request raised no notice"));
    } finally {
      f.restore();
      mock.restoreAll();
    }
    return { asked, caches, errors };
  }

  test("a plan with no such file says so instead of doing nothing, and asks for the active plan, fresh", async () => {
    const { asked, caches, errors } = await fitWith(404);
    assert.equal(asked.length, 1);
    assert.deepEqual(caches, ["reload"], "an operator asking now must not be answered from the HTTP cache");
    assert.match(asked[0], /plan=p9/, "the active plan id was not sent as the cache-bust");
    assert.equal(errors.length, 1, `expected a notice, got ${JSON.stringify(errors)}`);
    assert.match(errors[0], /No file matching "stage plot"/);
  });

  test("a failed load says so instead of doing nothing", async () => {
    const { errors } = await fitWith(502);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /Couldn't load the file/);
  });
  test("the height comes from the box as it is when the file arrives, not as it was at the click", async () => {
    // A 2:1 picture decoded without a real image pipeline: jsdom decodes nothing.
    const g = globalThis as unknown as Record<string, unknown>;
    const realImage = g.Image;
    const realCreate = URL.createObjectURL;
    const realRevoke = URL.revokeObjectURL;
    const proto = window.HTMLCanvasElement.prototype as unknown as Record<string, unknown>;
    const realCtx = proto.getContext;
    const realData = proto.toDataURL;
    g.Image = class {
      naturalWidth = 1000;
      naturalHeight = 500;
      onload: (() => void) | null = null;
      set src(_: string) { queueMicrotask(() => this.onload?.()); }
    };
    URL.createObjectURL = () => "blob:x";
    URL.revokeObjectURL = () => {};
    proto.getContext = () => ({ drawImage() {} });
    proto.toDataURL = () => "data:image/png;base64,";
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const f = stubFetchWithLog(async (url) => {
      if (url.includes("/api/pco/attachment?")) {
        await gate;
        return { ok: true, status: 200, headers: new Headers({ "content-type": "image/png" }), arrayBuffer: async () => new ArrayBuffer(4) };
      }
      return ok([]);
    });
    const heights: number[] = [];
    const canvas = { width: 1920, height: 1080, background: null };
    const config = { type: "plan-attachment", match: "stage plot" } as Extract<LayoutObjectConfig, { type: "plan-attachment" }>;
    const view = (w: number) =>
      React.createElement(
        TooltipProvider,
        null,
        React.createElement(PlanAttachmentConfig, {
          c: config,
          onConfig: () => {},
          o: { id: "o1", x: 0, y: 0, w, h: 0.5 } as LayoutObject,
          canvas,
          onGeom: (g: { h?: number }) => { if (g.h !== undefined) heights.push(g.h); },
        }),
      );
    try {
      const { rerender } = render(view(0.5));
      await settle();
      fireEvent.click(screen.getByRole("button", { name: /Fit box to file/ }));
      await settle();
      // The operator narrows the box while the file is still loading.
      rerender(view(0.25));
      await settle();
      release();
      await eventually(() => assert.equal(heights.length, 1, "Fit box to file never sized the box"));
      const fromNewWidth = (0.25 * 1920) / 2 / 1080;
      assert.ok(Math.abs(heights[0] - fromNewWidth) < 1e-9, `height came from the old width: ${heights[0]}, want ${fromNewWidth}`);
    } finally {
      f.restore();
      g.Image = realImage;
      URL.createObjectURL = realCreate;
      URL.revokeObjectURL = realRevoke;
      proto.getContext = realCtx;
      proto.toDataURL = realData;
    }
  });
});
