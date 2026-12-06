import { strict as assert } from "node:assert";
import { after, describe, test } from "node:test";

// The DOM must exist before the component modules are evaluated - a `before`
// hook runs after the module body, so a static import would render into nothing.
import { installDom } from "../test-dom.js";

const teardown = installDom();

const { DESTINATIONS, SETTINGS_DESTINATIONS, ALL_DESTINATIONS, destinationsById } = await import("./destinations.js");
const { DEFAULT_SIDEBAR, SIDEBAR_PAGE_IDS, resolveSidebar } = await import("@main/services/sidebar-arrangement");
const { PlanRoute } = await import("./settings-routes.js");
const { readinessChecks } = await import("./home/readiness.js");
const { isOperatorPath } = await import("../../main/services/routes/operator-paths.js");
const { OPERATOR_PATHS } = await import("../../main/services/routes/operator-paths.js");

after(() => {
  teardown();
});

describe("readiness checks point at a page that can flash their target", () => {
  // Home's "What is not ready" list sends the operator to `route` and then flashes
  // `flash` there. Home itself is the grid, so a check that routes to "/" has no
  // target to find: the flash gives up quietly and the operator lands on a page
  // that never answers. "A plan selected" did exactly this after the plan picker
  // moved out to /plan.
  const failing = readinessChecks({ pcoConfigured: false, planId: null, views: [], outputs: [] } as unknown as StageState, []);

  test("every failing check names a destination that is not Home", () => {
    for (const c of failing) {
      const dest = ALL_DESTINATIONS.find((d) => d.path === c.route);
      assert.ok(dest, `${c.id} sends the operator to ${c.route}, which is not a destination`);
      assert.notEqual(dest.path, "/", `${c.id} sends the operator to Home, which carries no flash target`);
    }
  });

  test("A plan selected goes to the page that draws the plan picker", () => {
    const route = failing.find((c) => c.id === "plan")?.route;
    const planPage = ALL_DESTINATIONS.find((d) => d.Component === PlanRoute);
    assert.ok(planPage, "no destination draws PlanRoute");
    assert.equal(route, planPage.path);
  });
});

describe("operator destinations", () => {
  test("every destination is a path the server routes to the operator app", () => {
    // A rail entry the server does not claim renders the kiosk instead: the
    // link looks right, and clicking it leaves the shell entirely.
    // Asked through isOperatorPath rather than the raw list, because "/" is
    // deliberately special-cased there: as a list entry it would prefix-match
    // every path and claim /display-N, blacking out every wall screen.
    for (const d of ALL_DESTINATIONS) {
      assert.ok(isOperatorPath(d.path), `${d.path} is in the rail but the server does not route it`);
    }
  });

  test("every operator path the server claims has a destination", () => {
    // The reverse gap is a page that exists and is unreachable. Asserted as an
    // EXACT set rather than a count, so adding one on either side fails loudly.
    // "/" is excluded from both sides: it is routed by the special case above,
    // not by the list. Every OTHER operator path must have a destination.
    const railTops = new Set(
      ALL_DESTINATIONS.filter((d) => d.path !== "/").map((d) => `/${d.path.split("/")[1]}`),
    );
    // Retired paths are routed for their REDIRECTS (see redirects.tsx) and
    // deliberately have no rail entry: /views and /displays merged into
    // /screens. They stay routed so bookmarks land.
    //
    // /plan is NOT among them any more. It folded into Home in Phase 2 and came
    // back out when Home became a grid — a fixed block of PCO controls is
    // furniture on a page whose whole point is that the operator arranges it.
    const retired = new Set(["/views", "/displays", "/scriptview"]);
    // /consoles has no STATIC destination: its rail entries are one per console
    // the operator built, derived from state in rail.tsx. The server must still
    // claim the path or a direct load serves the kiosk bundle — which is exactly
    // the bug that put it here.
    const dynamic = new Set(["/consoles"]);
    const expected = OPERATOR_PATHS.filter((p) => !retired.has(p) && !dynamic.has(p));
    assert.deepEqual(
      [...railTops].sort(),
      [...expected].sort(),
      "the rail and the server's operator paths must be the same set",
    );
  });

  test("a console produces a rail entry, so /consoles is not an empty exemption", async () => {
    // The exemption above says console rail entries come from state. This checks
    // that claim by RUNNING the derivation the rail and the shell both call,
    // rather than by reading rail.tsx for a string — a source scan is satisfied
    // by a comment, and this one was, right up until the derivation moved file.
    const { consolePages } = await import("./active-page.js");
    const views = [
      { id: "home", name: "Home", kind: "custom", surface: "console", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "view-monitor-world", name: "Monitor World", kind: "custom", surface: "console", createdAt: "2026-01-01T00:00:00.000Z" },
      { id: "view-lobby", name: "Lobby", kind: "slots", createdAt: "2026-01-01T00:00:00.000Z" },
    ] as unknown as Parameters<typeof consolePages>[0];
    // Exactly one: the slots View is not a console, and Home is filtered out.
    assert.deepEqual(
      consolePages(views).map((p) => p.path),
      ["/consoles/view-monitor-world"],
      "consoles no longer produce /consoles/<id> entries from state",
    );
  });

  test("the server routes every Q-SYS page to the app, so an iPad's direct load of a panel is not the kiosk", () => {
    // A panel is only ever opened by a direct load (an iPad's home-screen link), the
    // exact case the /consoles exemption once hid.
    for (const p of ["/qsys/zone-1", "/qsys/zone-1/", "/qsys/manage", "/qsys/manage/zone-1"]) {
      assert.ok(isOperatorPath(p), `${p} would be served the kiosk bundle`);
    }
  });

  test("Mic slots is a Screens destination the server routes, so a deep link to a board loads the app", () => {
    // A slots screen's Edit goes to /mic-slots?board=<id>. A path the server does not
    // claim serves the kiosk bundle on a reload or a pasted link, which only shows up
    // off the rail.
    assert.ok(DESTINATIONS.some((d) => d.path === "/mic-slots"), "no /mic-slots destination");
    assert.ok(isOperatorPath("/mic-slots"));
    assert.ok(isOperatorPath("/mic-slots?board=b-1"));
    const screens = DEFAULT_SIDEBAR.find((g) => g.label === "Screens");
    assert.ok(screens?.members.includes("mic-slots"), "Mic slots is not in the Screens group");
  });

  test("paths and labels are unique", () => {
    assert.equal(new Set(ALL_DESTINATIONS.map((d) => d.path)).size, ALL_DESTINATIONS.length);
    assert.equal(new Set(ALL_DESTINATIONS.map((d) => d.label)).size, ALL_DESTINATIONS.length);
  });

  test("the sidebar's default arrangement lists every destination exactly once, and nothing else", () => {
    // The server validates a saved sidebar against DEFAULT_SIDEBAR and cannot
    // import this file, so the two lists are held to each other here. A
    // destination missing from it is a page the sidebar never draws; one listed
    // twice is drawn twice; one that is not a destination is a dead row.
    assert.equal(new Set(SIDEBAR_PAGE_IDS).size, SIDEBAR_PAGE_IDS.length, "a page is in two default sections");
    assert.deepEqual([...SIDEBAR_PAGE_IDS].sort(), ALL_DESTINATIONS.map((d) => d.id).sort());
    assert.equal(new Set(ALL_DESTINATIONS.map((d) => d.id)).size, ALL_DESTINATIONS.length, "two destinations share an id");
  });

  test("configuration sits in the Settings section and work outside it", () => {
    const settings = DEFAULT_SIDEBAR.find((s) => s.id === "settings")?.members ?? [];
    assert.deepEqual([...settings].sort(), SETTINGS_DESTINATIONS.map((d) => d.id).sort());
  });

  test("a saved place survives a destination's path being renamed", () => {
    // Saved with Stage plots moved up beside Home. A later release moves the
    // page's route; the rail draws the saved arrangement through
    // destinationsById, so the page must still be found, at its new path.
    const saved = {
      sections: DEFAULT_SIDEBAR.map((s) => ({
        ...s,
        members: s.id === "top" ? ["home", "stageplots"] : s.members.filter((m) => m !== "stageplots"),
      })),
      hidden: [],
    };
    const resolved = resolveSidebar(saved, { all: [], hidden: new Set<string>() });
    const renamed = ALL_DESTINATIONS.map((d) => (d.id === "stageplots" ? { ...d, path: "/stageplots/manage" } : d));
    const byId = destinationsById(renamed);
    const top = resolved.sections[0].members.map((id) => byId.get(id));
    assert.deepEqual(
      top.map((d) => [d?.label, d?.path]),
      [["Home", "/"], ["Stage plots", "/stageplots/manage"]],
    );
  });

  test("settings destinations all live under /settings", () => {
    // The split is the point of the phase: work in the rail, configuration
    // under Settings. One leaking out puts a config page back among the work.
    for (const d of SETTINGS_DESTINATIONS) {
      assert.ok(d.path.startsWith("/settings/"), `${d.path} is not under /settings`);
    }
    for (const d of DESTINATIONS) {
      assert.ok(!d.path.startsWith("/settings"), `${d.path} is work but sits under /settings`);
    }
  });

  test("no destination label carries an emoji", () => {
    const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
    for (const d of ALL_DESTINATIONS) {
      assert.equal(emoji.test(d.label), false, `${d.label} contains an emoji`);
    }
  });
});

describe("the kiosk no longer serves operator surfaces", () => {
  test("root-view renders only the display picker and the kiosk outlet", async () => {
    // root-view.tsx used to switch on window.location.pathname for /history,
    // /patch, /baptism and /servicecue. Those belong to the operator app now,
    // and a branch left behind means two components can answer one URL
    // depending on which document the server happened to serve.
    //
    // This reads source, which this repo has been burned by. It is acceptable
    // only because it strips whole-line comments and matches on component
    // identifiers that prose would not contain - and because the routing is
    // also driven against the real server in the same change.
    const fs = await import("node:fs/promises");
    const src = await fs.readFile(new URL("../main/root-view.tsx", import.meta.url), "utf8");
    const code = src
      .split("\n")
      .filter((l) => !l.trim().startsWith("//") && !l.trim().startsWith("*") && !l.trim().startsWith("/*"))
      .join("\n");
    for (const gone of ["HistoryView", "BaptismOperatorView", "PatchView", "ServiceCueIndex", "ServiceCuePlan"]) {
      assert.equal(
        code.includes(gone),
        false,
        `root-view.tsx still renders ${gone}; the operator app owns that route`,
      );
    }
  });

  test("the two duplicate wrappers are gone from the tree", async () => {
    // history-view.tsx and baptism-operator-view.tsx wrapped the very
    // components their settings tabs render. Leaving one behind is a second
    // copy that drifts. patch-view.tsx and servicecue-index-view.tsx are NOT
    // duplicates and must survive - they are the volunteer patch view and the
    // rundown viewer.
    const fs = await import("node:fs/promises");
    const exists = async (rel: string) => {
      try {
        await fs.access(new URL(rel, import.meta.url));
        return true;
      } catch {
        return false;
      }
    };
    assert.equal(await exists("../main/history-view.tsx"), false, "history-view.tsx must be deleted");
    assert.equal(await exists("../main/baptism-operator-view.tsx"), false, "baptism-operator-view.tsx must be deleted");
    assert.equal(await exists("../main/patch-view.tsx"), true, "patch-view.tsx is a distinct surface and must stay");
    assert.equal(await exists("../main/servicecue-index-view.tsx"), true, "servicecue-index-view.tsx is a distinct surface and must stay");
  });
});

describe("retired paths still land somewhere", () => {
  test("every moved route points at a destination that exists", async () => {
    // A redirect to a path with no route is a 404 with extra steps - and these
    // are paths that SHIPPED, so they are in bookmarks and in Getting Started.
    const { MOVED_ROUTES } = await import("./redirects.js");
    const known = new Set(ALL_DESTINATIONS.map((d) => d.path));
    for (const [from, to] of Object.entries(MOVED_ROUTES)) {
      assert.ok(known.has(to), `${from} redirects to ${to}, which is not a routed destination`);
    }
  });

  test("no retired path is also a live destination", () => {
    // Both a redirect and a destination for one path is ambiguous, and which
    // wins depends on route order rather than intent.
    const known = new Set(ALL_DESTINATIONS.map((d) => d.path));
    for (const from of ["/views", "/displays"]) {
      assert.equal(known.has(from), false, `${from} is retired but still a destination`);
    }
  });
});
