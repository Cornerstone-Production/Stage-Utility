// Two colours saved before either save has answered both show at once.
//
// The optimistic list was built from the colours of the render the toggle came
// from, so a second toggle before a re-render rebuilt the list without the first.
//
// Nothing below passes a DOM node to assert.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, cleanup, act } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { STAGE_STATE_KEY, shareStageState, __resetForTests } = await import("../../main/use-stage-state.js");
const { useSavedColors } = await import("./use-saved-colors.js");

const STATE = { savedColors: ["#111111"] } as unknown as StageState;
let release = () => {};
const held = new Promise<void>((r) => (release = r));
const stub = stubFetchWithLog(async (url, init) => {
  if (url.includes("/api/saved-colors")) {
    await held;
    const { color } = JSON.parse(String(init?.body)) as { color: string };
    return ok({ ...STATE, savedColors: [color, ...STATE.savedColors] });
  }
  return ok(url.includes("/api/state") ? STATE : {});
});

after(() => {
  stub.restore();
  unmountAndTeardown(cleanup, teardown);
});
afterEach(() => {
  cleanup();
  __resetForTests();
});

test("two colours saved before either answers are both shown", async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  shareStageState(client);
  client.setQueryData(STAGE_STATE_KEY, STATE);
  let saved: ReturnType<typeof useSavedColors> | null = null;
  function Probe() {
    saved = useSavedColors();
    return null;
  }
  render(React.createElement(QueryClientProvider, { client }, React.createElement(Probe)));
  await settle();
  const toggle = saved!.toggle;

  let saves: Promise<void>[] = [];
  act(() => {
    saves = [toggle("#aaaaaa"), toggle("#bbbbbb")];
  });
  const shown = client.getQueryData<StageState>(STAGE_STATE_KEY)?.savedColors;
  release();
  await act(async () => {
    await Promise.all(saves);
  });
  assert.deepEqual(shown, ["#bbbbbb", "#aaaaaa", "#111111"], "the second save took the first off the screen");
});
