// A toggle in the followed-teams picker must never save a list the panel has not read.
//
// The panel saves the WHOLE list on every toggle. Before the stored list had
// loaded, or after the read failed, the list it edited was `[]`, so one click
// saved `[team]` over every team the operator follows. Found the next Sunday.
//
// Driven through the real panel and the real api.ts client; only `fetch` is
// stubbed. Every team and id below is INVENTED. This is a public repository.

import assert from "node:assert/strict";
import { after, afterEach, describe, test } from "node:test";

import { eventually, installRenderDom, settle, unmountAndTeardown } from "../../test-dom.js";
import { ok, reply, stubFetchWithLog } from "../../test-fixtures/fetch-log.js";

const teardown = installRenderDom();

const { render, screen, cleanup, fireEvent } = await import("@testing-library/react");
const React = await import("react");
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { ScoresTeamsPanel } = await import("./scores-teams-panel.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(() => cleanup());

const team = (teamId: string, displayName: string): ScoreFavourite => ({
  league: "mlb",
  teamId,
  displayName,
  abbreviation: displayName.slice(0, 3).toUpperCase(),
  logo: null,
  color: "#204060",
});
const STORED = team("901", "Harbour City Anchors");
const OTHER = team("902", "Prairie Line Threshers");
const THIRD = team("903", "Summit Pass Wardens");

/** How the stored list's read answers. */
type Read = "pending" | "fails" | "loads" | "then-fails";

function stub(read: Read) {
  const posts: string[][] = [];
  let gets = 0;
  const f = stubFetchWithLog((url, init) => {
    if (url.startsWith("/api/scores/teams")) return ok([STORED, OTHER, THIRD]);
    if (url.startsWith("/api/scores/favourites")) {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { favourites: ScoreFavourite[] };
        posts.push(body.favourites.map((x) => x.teamId));
        if (read === "then-fails") return reply(500, { error: "disk full" });
        return ok(body);
      }
      gets++;
      if (read === "pending") return new Promise(() => {});
      if (read === "fails" || (read === "then-fails" && gets > 1)) return reply(500, { error: "disk unreadable" });
      return ok({ favourites: [STORED] });
    }
    return ok({});
  });
  return { ...f, posts, gets: () => gets };
}

function mount() {
  // A fresh client per test: a shared one would already hold the list and never be pending.
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
  return render(React.createElement(QueryClientProvider, { client }, React.createElement(ScoresTeamsPanel)));
}

/** Everything an operator can do to tick a team: open the picker, pick MLB, tick OTHER. Each step only if the panel lets it happen. */
async function tryToggle(): Promise<void> {
  fireEvent.click(screen.getByRole("button", { name: "Add a team" }));
  await settle();
  const league = screen.queryByRole("button", { name: /MLB/ });
  if (league) fireEvent.click(league);
  await settle({ ms: 20 });
  const option = screen.queryByRole("option", { name: new RegExp(OTHER.displayName) });
  if (option) fireEvent.click(option);
  await settle({ ms: 20 });
}

describe("followed teams are only edited once they have been read", () => {
  test("a toggle before the stored list loads writes nothing", async () => {
    const f = stub("pending");
    try {
      mount();
      await settle();
      await tryToggle();
      assert.deepEqual(f.posts, [], `a toggle before the read saved ${JSON.stringify(f.posts)} over the stored list`);
      assert.equal(screen.getByRole("button", { name: "Add a team" }).hasAttribute("disabled"), true, "the picker is open to edits before the read");
    } finally {
      f.restore();
    }
  });

  test("a toggle after a failed read writes nothing, and the failure offers a retry", async () => {
    const f = stub("fails");
    try {
      mount();
      // The query retries once of its own accord; wait for both reads to have failed.
      await eventually(() => assert.ok(f.gets() >= 2, `${f.gets()} reads so far`));
      await settle({ ms: 20 });
      await tryToggle();
      assert.deepEqual(f.posts, [], `a toggle after a failed read saved ${JSON.stringify(f.posts)} over the stored list`);
      assert.equal(Boolean(screen.queryByText(/No teams followed yet/)), false, "a failed read is drawn as an empty list");
      await eventually(() => assert.ok(screen.queryByRole("button", { name: "Retry" }), "no Retry beside the failed read"));
      assert.ok(f.logs.some((l) => l.tag === "scores"), "the failed read never reached /log");
    } finally {
      f.restore();
    }
  });

  test("control: a toggle after a good load adds to the stored list", async () => {
    const f = stub("loads");
    try {
      mount();
      await eventually(() => assert.ok(screen.queryByRole("button", { name: `Stop following ${STORED.displayName}` })));
      await tryToggle();
      await eventually(() => assert.deepEqual(f.posts, [["901", "902"]]));
    } finally {
      f.restore();
    }
  });
});

// The picker can already be open when the list goes unreadable: a save is refused,
// the panel reads the stored list back, and that read fails too. The open picker
// is still clickable then, so it is the writer that must refuse the edit.
test("a toggle in an open picker after the list became unreadable writes nothing", async () => {
  const f = stub("then-fails");
  try {
    mount();
    await eventually(() => assert.ok(screen.queryByRole("button", { name: `Stop following ${STORED.displayName}` })));
    await tryToggle();
    // The refused save, then the read-back and its one retry, both failing.
    await eventually(() => assert.ok(f.gets() >= 3, `${f.gets()} reads so far`));
    await settle({ ms: 20 });
    const third = screen.queryByRole("option", { name: new RegExp(THIRD.displayName) });
    assert.ok(third, "the picker closed, so this test no longer reaches the writer");
    fireEvent.click(third);
    await settle({ ms: 20 });
    assert.deepEqual(f.posts, [["901", "902"]], `a toggle on an unread list saved ${JSON.stringify(f.posts.slice(1))} over the stored list`);
  } finally {
    f.restore();
  }
});
