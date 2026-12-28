// Every screen a wall display can land on, asserted without a browser.
//
// Before resolveScreen existed, the only way to check "a blackout beats the
// routed view" or "a lock never applies in the settings preview" was to open a
// kiosk page and look at it. These are the same decisions, run as functions.

import assert from "node:assert/strict";
import { test, describe } from "node:test";

import { ownScreen, resolveScreen, type ScreenInput } from "./stage-screen.js";

// ---- fixtures ---------------------------------------------------------------

function resolvedOutput(over: Partial<ResolvedOutput> = {}): ResolvedOutput {
  return {
    viewId: "v1",
    kind: "slots",
    ndiSource: null,
    viewName: "Mic board",
    blackout: false,
    locked: false,
    hideTopBar: false,
    allowHls: true,
    videoQuality: "auto",
    groups: [],
    textSize: null,
    ...over,
  };
}

function stageState(over: Partial<StageState> = {}): StageState {
  return {
    pcoConfigured: true,
    views: [{ id: "v1", name: "Mic board", kind: "slots" }],
    outputs: [{ id: "display-1", name: "Stage left", viewId: "v1" }],
    resolvedByOutput: { "display-1": resolvedOutput() },
    slotsByView: {},
    ...over,
  } as unknown as StageState;
}

function input(over: Partial<ScreenInput> = {}): ScreenInput {
  return {
    state: stageState(),
    isLoading: false,
    error: null,
    displayId: "display-1",
    previewViewId: null,
    previewOutputId: null,
    ...over,
  };
}

// ---- lifecycle --------------------------------------------------------------

describe("lifecycle comes first", () => {
  test("loading beats everything, including a blackout", () => {
    const screen = resolveScreen(input({
      isLoading: true,
      state: stageState({ resolvedByOutput: { "display-1": resolvedOutput({ blackout: true }) } }),
    }));
    assert.equal(screen.k, "loading");
  });

  test("an error beats a missing state", () => {
    const screen = resolveScreen(input({ error: "SSE dropped", state: null }));
    assert.deepEqual(screen, { k: "error", message: "SSE dropped" });
  });

  test("a missing state is an error, not an empty screen", () => {
    const screen = resolveScreen(input({ state: null }));
    assert.deepEqual(screen, { k: "error", message: "State is unavailable." });
  });
});

// ---- output state -----------------------------------------------------------

describe("output state", () => {
  test("BLACKOUT beats the routed view", () => {
    // Toggling blackout off must restore the view instantly, so blackout is a
    // state, not a property of the view.
    const screen = resolveScreen(input({
      state: stageState({ resolvedByOutput: { "display-1": resolvedOutput({ blackout: true }) } }),
    }));
    assert.equal(screen.k, "blackout");
  });

  test("a blackout with nothing routed is still black, not the unrouted placeholder", () => {
    // Blackout is checked BEFORE routing: an operator who blacks out a screen
    // gets black, whatever that screen is (or is not) showing.
    const screen = resolveScreen(input({
      state: stageState({
        resolvedByOutput: { "display-1": resolvedOutput({ viewId: null, blackout: true }) },
      }),
    }));
    assert.equal(screen.k, "blackout");
  });

  test("a PREVIEW ignores blackout", () => {
    // The settings live preview renders a view regardless of output routing.
    const screen = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({ resolvedByOutput: { "preview-v1": resolvedOutput({ blackout: true }) } }),
    }));
    assert.equal(screen.k, "view");
  });

  test("an output with no view routed is unrouted, not empty", () => {
    const screen = resolveScreen(input({
      state: stageState({ resolvedByOutput: { "display-1": resolvedOutput({ viewId: null }) } }),
    }));
    assert.equal(screen.k, "unrouted");
  });

  test("an output the server never resolved is unrouted", () => {
    const screen = resolveScreen(input({ state: stageState({ resolvedByOutput: {} }) }));
    assert.equal(screen.k, "unrouted");
  });

  // The address is the key: an unmatched path segment is looked up as it is, so a
  // name every plain object inherits must read as no output, not as one.
  test("an address naming a member every object inherits is unrouted, and in no group", () => {
    for (const displayId of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      const screen = resolveScreen(input({ state: stageState({ resolvedByOutput: {} }), displayId }));
      assert.equal(screen.k, "unrouted", displayId);
      assert.deepEqual(ownScreen({ state: stageState({ resolvedByOutput: {} }), displayId, previewViewId: null })?.groups, [], displayId);
    }
  });

  test("carries the lock through, and never locks a preview", () => {
    const locked = resolveScreen(input({
      state: stageState({ resolvedByOutput: { "display-1": resolvedOutput({ locked: true }) } }),
    }));
    assert.equal(locked.k === "view" && locked.locked, true);

    // The settings preview iframe is inside the operator app, where navigation
    // has to keep working — a lock must never follow the View into it.
    const preview = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({ resolvedByOutput: { "preview-v1": resolvedOutput({ locked: true }) } }),
    }));
    assert.equal(preview.k === "view" && preview.locked, false);
  });

  test("a preview standing in for a screen takes its hidden bar, and nothing else", () => {
    // The three per-output flags used to travel together on one nulled
    // `resolved`, and this is the failure that split creates: unpicking the
    // wrong one leaks a screen's blackout or its lock into a console full of
    // thumbnails. All three arms, each naming what leaked.
    const preview = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      previewOutputId: "display-1",
      state: stageState({
        resolvedByOutput: {
          "display-1": resolvedOutput({ blackout: true, locked: true, hideTopBar: true }),
        },
      }),
    }));
    assert.notEqual(preview.k, "blackout", "the output's BLACKOUT reached the preview — the Screens page is a grid of black rectangles");
    assert.equal(preview.k === "view" && preview.locked, false, "the output's LOCK reached the preview — the console's own preview cannot navigate");
    assert.equal(preview.k === "view" && preview.hideTopBar, true, "the preview did not take the screen's hidden top bar — the Screens card shows nothing when the operator hides it");
  });

  test("a preview standing in for nothing keeps its bar", () => {
    // The View editor's own preview and the "not on a screen" card: there is no
    // screen behind them, so no screen's setting applies.
    const preview = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({ resolvedByOutput: { "display-1": resolvedOutput({ hideTopBar: true }) } }),
    }));
    assert.equal(preview.k === "view" && preview.hideTopBar, false);
  });

  test("a preview never reads a screen's settings off its own slug", () => {
    // `preview-v1` as an OUTPUT id. `resolved` is still null in a preview, and
    // the stand-in is named explicitly or not at all.
    const preview = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({ resolvedByOutput: { "preview-v1": resolvedOutput({ hideTopBar: true }) } }),
    }));
    assert.equal(preview.k === "view" && preview.hideTopBar, false);
  });

  test("a real display never takes a stand-in named in its own URL", () => {
    // A wall screen's address is its identity. previewOutputId is ignored off a
    // real display — the reader (preview-url.ts) refuses to produce one, and the
    // resolver would ignore it anyway.
    const screen = resolveScreen(input({
      previewOutputId: "display-2",
      state: stageState({
        outputs: [
          { id: "display-1", name: "Stage left", viewId: "v1" },
          { id: "display-2", name: "Stage right", viewId: "v1" },
        ],
        resolvedByOutput: {
          "display-1": resolvedOutput(),
          "display-2": resolvedOutput({ hideTopBar: true }),
        },
      } as Partial<StageState>),
    }));
    assert.equal(screen.k === "view" && screen.hideTopBar, false, "a display took another screen's settings from a query param");
  });

  test("a screen's kept text size reaches the display and the preview standing in for it, and nothing else", () => {
    const state = stageState({ resolvedByOutput: { "display-1": resolvedOutput({ textSize: 200 }) } });
    const display = resolveScreen(input({ state }));
    assert.equal(display.k === "view" && display.textSize, 200);

    const card = resolveScreen(input({ displayId: "preview-v1", previewViewId: "v1", previewOutputId: "display-1", state }));
    assert.equal(card.k === "view" && card.textSize, 200, "the Screens card drew the rundown at a size the display does not");

    const viewEditor = resolveScreen(input({ displayId: "preview-v1", previewViewId: "v1", state }));
    assert.equal(viewEditor.k === "view" && viewEditor.textSize, null, "a View's own preview took a screen's size");

    const unset = resolveScreen(input());
    assert.equal(unset.k === "view" && unset.textSize, null);
  });

  test("the lock reaches the unrouted and not-configured screens too", () => {
    const unrouted = resolveScreen(input({
      state: stageState({
        resolvedByOutput: { "display-1": resolvedOutput({ viewId: null, locked: true }) },
      }),
    }));
    assert.deepEqual(unrouted, { k: "unrouted", displayName: null, locked: true, hideTopBar: false });

    const notConfigured = resolveScreen(input({
      state: stageState({
        pcoConfigured: false,
        resolvedByOutput: { "display-1": resolvedOutput({ locked: true }) },
      }),
    }));
    assert.deepEqual(notConfigured, { k: "not-configured", displayName: null, locked: true, hideTopBar: false });
  });

  test("names the display only when there is more than one", () => {
    // Today displayName is null on a single-display install. Preserve that.
    const single = resolveScreen(input());
    assert.equal(single.k === "view" && single.displayName, null);

    const multi = resolveScreen(input({
      state: stageState({
        outputs: [
          { id: "display-1", name: "Stage left", viewId: "v1" },
          { id: "display-2", name: "Stage right", viewId: "v1" },
        ] as unknown as Output[],
      }),
    }));
    assert.equal(multi.k === "view" && multi.displayName, "Stage left");
  });

  test("a display id with no Output of its own is not named after the URL", () => {
    // This used to render the id — so a mistyped or stale address labelled the
    // screen with the URL fragment it was opened at. There is no name to show
    // here, and blank says that better than "display-9" does.
    const screen = resolveScreen(input({
      displayId: "display-9",
      state: stageState({
        outputs: [
          { id: "display-1", name: "Stage left", viewId: "v1" },
          { id: "display-2", name: "Stage right", viewId: "v1" },
        ] as unknown as Output[],
        resolvedByOutput: { "display-9": resolvedOutput() },
      }),
    }));
    assert.equal(screen.k === "view" && screen.displayName, null);
  });

  test("no screen is ever named after the URL it was opened at", () => {
    // The rule, rather than one instance of it: whatever the path was, the name
    // on the wall is an Output's name or nothing. Both routes that used to leak
    // it are covered — an id with no Output, and a preview of a deleted View.
    const outputs = [
      { id: "display-1", name: "Stage left", viewId: "v1" },
      { id: "display-2", name: "Stage right", viewId: "v1" },
    ] as unknown as Output[];
    const paths: [string, string | null][] = [
      ["display-9", null],
      ["left-mic", null],
      ["preview-gone", "gone"],
    ];
    for (const [displayId, previewViewId] of paths) {
      const screen = resolveScreen(input({
        displayId,
        previewViewId,
        state: stageState({ views: [], outputs, resolvedByOutput: { [displayId]: resolvedOutput() } }),
      }));
      const named = "displayName" in screen ? screen.displayName : null;
      assert.notEqual(named, displayId, `${displayId} was rendered as its own name`);
      assert.equal(named, null);
    }
  });

  test("a preview is never named, however many displays exist", () => {
    const screen = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({
        outputs: [
          { id: "display-1", name: "Stage left", viewId: "v1" },
          { id: "display-2", name: "Stage right", viewId: "v1" },
        ] as unknown as Output[],
      }),
    }));
    assert.equal(screen.k === "view" && screen.displayName, null);
  });
});

// ---- view kind --------------------------------------------------------------

describe("the view kind", () => {
  test("prefers the preview's kind over the routed one", () => {
    const screen = resolveScreen(input({
      displayId: "preview-v2",
      previewViewId: "v2",
      state: stageState({
        views: [
          { id: "v1", name: "Mic board", kind: "slots" },
          { id: "v2", name: "Lobby", kind: "dashboard" },
        ] as unknown as View[],
        resolvedByOutput: { "preview-v2": resolvedOutput({ kind: "slots" }) },
      }),
    }));
    assert.equal(screen.k === "view" && screen.kind, "dashboard");
    assert.equal(screen.k === "view" && screen.isPreview, true);
  });

  test("takes the routed view's kind when not previewing", () => {
    const screen = resolveScreen(input({
      state: stageState({
        views: [{ id: "v1", name: "Lobby", kind: "dashboard" }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: "dashboard" }) },
      }),
    }));
    assert.equal(screen.k === "view" && screen.kind, "dashboard");
    assert.equal(screen.k === "view" && screen.isPreview, false);
  });

  test("resolves the View object the arm will need", () => {
    // StageView computed activeView separately in the custom arm, the script arm
    // and the slots arm — the same expression all three times. One resolution
    // here serves all of them.
    const custom = resolveScreen(input({
      state: stageState({
        views: [{ id: "v1", name: "Wall", kind: "custom", layout: { canvas: { width: 1920 }, objects: [] } }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: "custom" }) },
      }),
    }));
    assert.equal(custom.k === "view" && custom.view?.id, "v1");

    const script = resolveScreen(input({
      state: stageState({
        views: [{ id: "v1", name: "Script", kind: "script", serviceCueLayoutId: "sl1" }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: "script" }) },
      }),
    }));
    assert.equal(script.k === "view" && script.view?.serviceCueLayoutId, "sl1");
  });

  test("the preview's own View wins over the routed one", () => {
    const screen = resolveScreen(input({
      displayId: "preview-v2",
      previewViewId: "v2",
      state: stageState({
        views: [
          { id: "v1", name: "Mic board", kind: "slots" },
          { id: "v2", name: "Lobby", kind: "slots" },
        ] as unknown as View[],
      }),
    }));
    assert.equal(screen.k === "view" && screen.view?.id, "v2");
  });

  test("routing that points at a deleted View still resolves a screen, with no View", () => {
    const screen = resolveScreen(input({
      state: stageState({
        views: [],
        resolvedByOutput: { "display-1": resolvedOutput({ viewId: "gone" }) },
      }),
    }));
    assert.equal(screen.k === "view" && screen.view, null);
  });

  test("every non-slots kind reaches its own arm, with or without Planning Center", () => {
    // A RECORD over ViewKind, not a hand-written list. The list covered five of
    // eight and `calendar` was tested nowhere, so moving it into the slots gate
    // in stage-screen.ts compiled, satisfied the `never` check at the bottom of
    // that file, left every test here green — and put the "connect Planning
    // Center" screen on a calendar wall at an install that has no PCO, which is
    // precisely what that arm's comment says must not happen.
    //
    // The compiler names a kind nobody classified, so an eighth kind cannot be
    // added and quietly go unchecked.
    const REACHES: Record<ViewKind, "own arm" | "slots gate" | "needs a layout"> = {
      slots: "slots gate", // covered by the two slots tests below
      custom: "needs a layout", // covered by its own test above
      dashboard: "own arm",
      stage: "own arm",
      transcription: "own arm",
      script: "own arm",
      "spl-rundown": "own arm",
      calendar: "own arm",
    };

    for (const kind of (Object.keys(REACHES) as ViewKind[]).filter((k) => REACHES[k] === "own arm")) {
      // BOTH ways round. Reaching a view with PCO connected says nothing about
      // whether the kind is gated on it — that is the half the hard-coded list
      // could not have caught, since slots is the only kind whose content comes
      // from Planning Center at all.
      for (const pcoConfigured of [true, false]) {
        const screen = resolveScreen(input({
          state: stageState({
            pcoConfigured,
            views: [{ id: "v1", name: "V", kind }] as unknown as View[],
            resolvedByOutput: { "display-1": resolvedOutput({ kind }) },
          }),
        }));
        assert.equal(screen.k, "view", `${kind} should render a view (pcoConfigured: ${pcoConfigured})`);
        assert.equal(screen.k === "view" && screen.kind, kind);
      }
    }
  });

  test("a custom View with a layout renders it; one without is empty", () => {
    const drawn = resolveScreen(input({
      state: stageState({
        views: [{ id: "v1", name: "Wall", kind: "custom", layout: { canvas: { width: 1920 }, objects: [] } }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: "custom" }) },
      }),
    }));
    assert.equal(drawn.k, "view");

    const blank = resolveScreen(input({
      state: stageState({
        views: [{ id: "v1", name: "Wall", kind: "custom" }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: "custom" }) },
      }),
    }));
    assert.deepEqual(blank, { k: "empty", displayName: null, locked: false, hideTopBar: false });
  });

  test("slots without Planning Center is not-configured", () => {
    const screen = resolveScreen(input({ state: stageState({ pcoConfigured: false }) }));
    assert.equal(screen.k, "not-configured");
  });

  test("Planning Center is only a prerequisite for slots, not for the other kinds", () => {
    // A dashboard or a custom wall does not need PCO to draw itself, and the
    // check sits after those arms so it never intercepts them.
    const screen = resolveScreen(input({
      state: stageState({
        pcoConfigured: false,
        views: [{ id: "v1", name: "Lobby", kind: "dashboard" }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: "dashboard" }) },
      }),
    }));
    assert.equal(screen.k, "view");
  });

  test("a configured slots display reaches the slots arm", () => {
    const screen = resolveScreen(input());
    assert.deepEqual(screen, {
      k: "view",
      kind: "slots",
      view: { id: "v1", name: "Mic board", kind: "slots" },
      displayId: "display-1",
      displayName: null,
      locked: false,
      hideTopBar: false,
      isPreview: false,
      interactive: false,
      allowHls: true,
      textSize: null,
    });
  });

  test("a kind this build does not recognise says so, rather than drawing slots", () => {
    // Not hypothetical: the app ships a beta/main track switch, so a View kind
    // written by a beta build and read by a main build is a real path.
    //
    // This used to fall through to the Planning-Center check and the slots arm,
    // because slots was the end of the chain rather than a case of its own. A
    // kind with no arm therefore drew somebody's MIC SLOTS — an office wall
    // showing a department's slot grid, with nothing on screen to say the build
    // simply could not draw what it was routed to.
    const unknown = "holodeck" as ViewKind;
    const routed = resolveScreen(input({
      state: stageState({
        views: [{ id: "v1", name: "From the future", kind: unknown }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: unknown }) },
      }),
    }));
    assert.equal(routed.k, "unknown-kind");
    // The kind is carried so the screen can name it — "a holodeck view" tells an
    // operator which screen to re-route; "something went wrong" does not.
    assert.equal(routed.k === "unknown-kind" && routed.kind, unknown);

    // Planning Center gates SLOTS, not everything past the known kinds. An
    // unrecognised kind is unrecognised whether or not PCO is connected, and
    // saying "connect Planning Center" here would be a false lead.
    const noPco = resolveScreen(input({
      state: stageState({
        pcoConfigured: false,
        views: [{ id: "v1", name: "From the future", kind: unknown }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: unknown }) },
      }),
    }));
    assert.equal(noPco.k, "unknown-kind");
  });

  test("is interactive when its view is a console: that is what makes a screen a control surface", () => {
    // Every arm that draws a control reads `interactive`, which decides whether a
    // button on the screen actually fires. It is read from the view the arm
    // renders, not from anything stored on the screen, so what is drawn and
    // whether it works cannot disagree.
    const consoleView = { id: "v1", name: "Booth", kind: "custom", surface: "console", layout: { canvas: { width: 1920 }, objects: [] } };
    const wallView = { ...consoleView, surface: "display" };
    const showing = (view: object) => resolveScreen(input({
      state: stageState({ views: [view] as unknown as View[], resolvedByOutput: { "display-1": resolvedOutput({ kind: "custom" }) } }),
    }));
    const onConsole = showing(consoleView);
    assert.equal(onConsole.k === "view" && onConsole.interactive, true);
    const onWall = showing(wallView);
    assert.equal(onWall.k === "view" && onWall.interactive, false);
    // A view with no surface written is a wall view: nothing is live by inference.
    const { surface: _unset, ...legacy } = consoleView;
    const onLegacy = showing(legacy);
    assert.equal(onLegacy.k === "view" && onLegacy.interactive, false);
  });

  test("a preview of a console is never interactive: a picture of a screen must not fire its buttons", () => {
    const preview = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({
        views: [{ id: "v1", name: "Booth", kind: "custom", surface: "console", layout: { canvas: { width: 1920 }, objects: [] } }] as unknown as View[],
      }),
    }));
    assert.equal(preview.k === "view" && preview.isPreview, true);
    assert.equal(preview.k === "view" && preview.interactive, false);
  });

  test("carries the output's own allowHls, but a preview always reads allowed", () => {
    // A settings-page card is not the real screen it stands in for: showing a
    // B-frame feed as "can't play here" on the CARD would be wrong even while
    // the real wall it previews has its own HLS switch off.
    const off = resolveScreen(input({
      state: stageState({ resolvedByOutput: { "display-1": resolvedOutput({ allowHls: false }) } }),
    }));
    assert.equal(off.k === "view" && off.allowHls, false);

    const preview = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({
        outputs: [{ id: "preview-v1", name: "Not a screen", viewId: "v1" }] as unknown as Output[],
        // Even a resolved descriptor that itself says HLS is off, keyed under
        // the preview's own id, must not reach the preview: a preview has no
        // `resolved` at all (see resolveScreen), so this must be ignored.
        resolvedByOutput: { "preview-v1": resolvedOutput({ allowHls: false }) },
      }),
    }));
    assert.equal(preview.k === "view" && preview.allowHls, true, "a preview must always read HLS as allowed");
  });

  test("a real screen is its own id, message groups and video quality; a preview is no screen and has none", () => {
    // What a Messages widget follows, and what the alert overlay draws for. A
    // Screens-card iframe is a picture of another screen: if it answered for that
    // screen's groups, looking at the Screens page would draw alerts into every
    // thumbnail and offer replies for groups the thumbnail is not in.
    const groups = ["g-00000001", "g-00000002"];
    const state = stageState({
      resolvedByOutput: { "display-1": resolvedOutput({ groups, videoQuality: "720p" }), "preview-v1": resolvedOutput({ groups }) },
    });
    assert.deepEqual(ownScreen({ state, displayId: "display-1", previewViewId: null }), { outputId: "display-1", groups, videoQuality: "720p" });
    assert.equal(
      ownScreen({ state, displayId: "preview-v1", previewViewId: "v1" }),
      null,
      "a preview answered for a screen's groups",
    );
  });

  test("ownScreen: a page whose id matches no output is a screen in no group, and a preview is none", () => {
    const state = stageState();
    assert.deepEqual(ownScreen({ state, displayId: "nowhere", previewViewId: null }), { outputId: "nowhere", groups: [], videoQuality: "auto" });
    assert.equal(ownScreen({ state, displayId: "preview-v1", previewViewId: "v1" }), null);
    assert.deepEqual(ownScreen({ state: null, displayId: "display-1", previewViewId: null }), { outputId: "display-1", groups: [], videoQuality: "auto" });
  });

  test("a preview of a View that no longer exists says so, instead of drawing slots", () => {
    // The old `?? "slots"` sent this state to the slots arm, so previewing a
    // deleted View drew an empty mic-slot grid — a screen that looks like a
    // configuration mistake rather than a deleted view. There is no default kind
    // now: the one state that has no source of its own gets its own screen.
    const screen = resolveScreen(input({
      displayId: "preview-gone",
      previewViewId: "gone",
      state: stageState({ views: [] }),
    }));
    assert.equal(screen.k, "view-missing");
  });

  test("a deleted View is view-missing in a preview and unrouted on a real output", () => {
    // The two are NOT the same event and must not share a screen. On a real
    // output the server clears the routing (viewId: null), so the display is
    // genuinely unrouted; in a preview the URL still names the View, and what is
    // missing is the View itself.
    const preview = resolveScreen(input({
      displayId: "preview-gone",
      previewViewId: "gone",
      state: stageState({ views: [] }),
    }));
    assert.equal(preview.k, "view-missing");

    const output = resolveScreen(input({
      state: stageState({
        views: [],
        resolvedByOutput: { "display-1": resolvedOutput({ viewId: null }) },
      }),
    }));
    assert.equal(output.k, "unrouted");
  });

  test("every kind that reaches a view arm came from a real source", () => {
    // What replaced `?? "slots"`: there is no value the resolver invents. Each
    // kind on a `view` screen is either the previewed View's or the resolved
    // routing's, and the one case with neither returns view-missing above.
    const routed = resolveScreen(input({
      state: stageState({
        views: [{ id: "v1", name: "Lobby", kind: "dashboard" }] as unknown as View[],
        resolvedByOutput: { "display-1": resolvedOutput({ kind: "dashboard" }) },
      }),
    }));
    assert.equal(routed.k === "view" && routed.kind, "dashboard");

    // A preview reads its own View, never the routing sitting under its slug.
    const previewed = resolveScreen(input({
      displayId: "preview-v1",
      previewViewId: "v1",
      state: stageState({
        views: [{ id: "v1", name: "Captions", kind: "transcription" }] as unknown as View[],
        resolvedByOutput: { "preview-v1": resolvedOutput({ kind: "stage" }) },
      }),
    }));
    assert.equal(previewed.k === "view" && previewed.kind, "transcription");
  });
});
