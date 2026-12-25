// The shared providers, held to what app-providers.tsx says they do.
//
// The cases under "one test to the next" run in order: each checks what the one before
// it left behind.

import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, test } from "node:test";

import { scanSource } from "@main/services/fixtures/ast-scan";
import ts from "typescript";

import { eventually, installRenderDom, settle } from "../test-dom.js";

/** The packages loaded so far that settle something about the DOM as they load. */
const domBound = new Set<string>();
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (/^(@testing-library|@tanstack\/react-query|radix-ui|react-dom)/.test(specifier)) domBound.add(specifier);
    return nextResolve(specifier, context);
  },
});

const { appProviders } = await import("./app-providers.js");
const loadedByImport = [...domBound];
const refusal = await appProviders().then(() => "no refusal", (e: Error) => e.message);
const loadedByRefusal = [...domBound];

const teardown = installRenderDom();
const app = await appProviders();
const { client, render, renderHook, screen, fireEvent } = app;
const { useQuery, useQueryClient } = await import("@tanstack/react-query");
const { useEffect } = await import("react");
const { Tooltip } = await import("../components/ui/tooltip.js");
const { toast } = await import("../components/ui/toast.js");
const { confirm } = await import("../components/ui/confirm-dialog.js");
const { useHistoryShown } = await import("../settings/sections/history-shown.js");
after(teardown);

describe("before there is a DOM", () => {
  test("importing it loads nothing that binds to one", () => assert.deepEqual(loadedByImport, []));
  test("calling it says what to do first, and loads nothing", () => {
    assert.match(refusal, /call installDom\(\) or installRenderDom\(\) first/);
    assert.deepEqual(loadedByRefusal, []);
  });
});

describe("what a page stands in", () => {
  test("the client the test holds", () => {
    assert.equal(renderHook(() => useQueryClient()).result.current === client(), true);
  });

  test("the tooltip provider, without which a Tooltip throws", () => {
    render(<Tooltip label="More about it"><button type="button">Info</button></Tooltip>);
    assert.ok(screen.getByRole("button", { name: "Info" }));
  });

  test("History's kept lists", () => {
    assert.equal(renderHook(() => useHistoryShown()).result.current === null, false);
  });

  test("the Toaster and the ConfirmHost, once each", async () => {
    const { container } = render(<button type="button" onClick={() => { toast.info("Saved"); void confirm({ title: "Sure?", message: "It goes." }); }}>Go</button>);
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await settle();
    assert.equal(document.querySelectorAll("[data-su-toast]").length, 1);
    assert.equal(document.querySelectorAll('[role="alertdialog"]').length, 1);
    assert.equal(container.innerHTML, '<button type="button">Go</button>', "the container holds the page alone");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  });

  test("the ConfirmHost outside the tooltip provider, so a Tooltip in a confirm throws as it does in the app", async () => {
    render(<p>page</p>);
    const richMessage = <Tooltip label="More"><button type="button">Info</button></Tooltip>;
    await assert.rejects(async () => app.act(async () => void confirm({ title: "Sure?", richMessage })), /within `TooltipProvider`/);
  });

  test("still, once the page is drawn again with other props", () => {
    const Label = ({ text }: { text: string }) => <Tooltip label="t"><button type="button">{text}</button></Tooltip>;
    render(<Label text="one" />).rerender(<Label text="two" />);
    assert.ok(screen.getByRole("button", { name: "two" }));
  });

  // The syntax tree, so a comment naming a provider is not one. RouterProvider is the
  // test's own, and StrictMode does nothing in the built app.
  test("everything renderer/app/index.tsx puts around the router, and nothing else", () => {
    const tags = (file: string) =>
      scanSource(file, (n) => ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n))
        .map(({ node }) => (node as ts.JsxOpeningElement).tagName.getText())
        .filter((name) => !["React.StrictMode", "RouterProvider", "AroundPage"].includes(name));
    assert.deepEqual([...new Set(tags("renderer/test-fixtures/app-providers.tsx"))].sort(), tags("renderer/app/index.tsx").sort());
  });

  test("a client with the operator app's own settings, but nothing collected", async () => {
    const { queryClient } = await import("../app/router.js");
    const { queries, ...rest } = queryClient.getDefaultOptions();
    assert.deepEqual(client().getDefaultOptions(), { ...rest, queries: { ...queries, gcTime: Infinity } });
  });

  test("the same one for a second caller in the file", async () => assert.equal((await appProviders()) === app, true));
});

describe("one test to the next", () => {
  let answer: (v: string) => void = () => {};
  let lateSave: () => void = () => {};
  let unmounted = 0;
  let finished = false;
  function Reads({ name, read }: { name: string; read: () => Promise<string> }) {
    const { data } = useQuery({ queryKey: [name], queryFn: read });
    useEffect(() => () => void (unmounted += 1), []);
    return <p>{data ?? "reading"}</p>;
  }

  test("a page left on screen, one read landed, and a read and a save still out", async () => {
    render(<><Reads name="landed" read={async () => "here"} /><Reads name="out" read={() => new Promise((r) => { answer = r; })} /></>);
    await eventually(() => assert.ok(screen.getByText("here")));
    setTimeout(() => { finished = true; }, 0);
    const mine = client();
    lateSave = () => {
      assert.deepEqual(mine.getQueryCache().getAll(), [], "the last test's cache was kept");
      mine.setQueryData(["saved"], "for the last test");
    };
  });

  test("is gone: the tree, what it read, and what its save answers now", () => {
    assert.equal(unmounted, 2);
    assert.ok(finished, "what the last test started was not given a turn");
    assert.equal(document.body.textContent, "");
    lateSave();
    assert.deepEqual(client().getQueryCache().getAll().map((q) => q.queryKey), []);
  });

  test("an answer to the last test's read, landing in this one, reaches nobody", async () => {
    render(<Reads name="out" read={() => new Promise(() => {})} />);
    answer("the old answer");
    await settle();
    assert.ok(screen.getByText("reading"));
  });

  test("within one test the cache outlives the page, as it does in the app", async () => {
    const page = <Reads name="kept" read={async () => "first"} />;
    const first = render(page);
    await eventually(() => assert.ok(screen.getByText("first")));
    first.unmount();
    await settle();
    render(page);
    assert.ok(screen.getByText("first"), "drawn at once, from the cache");
    await settle();
  });
});
