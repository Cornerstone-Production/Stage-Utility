// Two colours saved before either save has answered both show at once.
//
// The optimistic list was built from the colours of the render the toggle came
// from, so a second toggle before a re-render rebuilt the list without the first.
//
// Nothing below passes a DOM node to assert.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { installRenderDom, settle } from "../../test-dom.js";
import { appProviders } from "../../test-fixtures/app-providers.js";
import { fakeNetwork } from "@main/services/fixtures/fake-network";
import { DEFAULT_STAGE_STATE } from "../../main/test-render-ctx.js";

const teardown = installRenderDom();

const { render, act, client } = await appProviders();
const { STAGE_STATE_KEY, shareStageState, __resetForTests } = await import("../../main/use-stage-state.js");
const { useSavedColors } = await import("./use-saved-colors.js");

const STATE: StageState = { ...DEFAULT_STAGE_STATE, savedColors: ["#111111"] };
let release = () => {};
const held = new Promise<void>((r) => (release = r));
fakeNetwork({
  "GET /api/state": STATE,
  "POST /api/saved-colors": async (req) => {
    await held;
    const { color } = req.body as { color: string };
    return { ...STATE, savedColors: [color, ...STATE.savedColors] };
  },
});

after(teardown);
afterEach(() => __resetForTests());

test("two colours saved before either answers are both shown", async () => {
  shareStageState(client());
  client().setQueryData(STAGE_STATE_KEY, STATE);
  let saved: ReturnType<typeof useSavedColors> | null = null;
  function Probe() {
    saved = useSavedColors();
    return null;
  }
  render(<Probe />);
  await settle();
  const toggle = saved!.toggle;

  let saves: Promise<void>[] = [];
  act(() => {
    saves = [toggle("#aaaaaa"), toggle("#bbbbbb")];
  });
  const shown = client().getQueryData<StageState>(STAGE_STATE_KEY)?.savedColors;
  release();
  await act(async () => {
    await Promise.all(saves);
  });
  assert.deepEqual(shown, ["#bbbbbb", "#aaaaaa", "#111111"], "the second save took the first off the screen");
});
