// app-providers.tsx — what the app wraps its pages in, for a test of a page.
//
//   const teardown = installRenderDom();
//   const { client, render, screen, fireEvent } = await appProviders();
//   const { PatchView } = await import("./patch-view.js");
//   after(teardown);
//   …
//   render(<PatchView />);
//   await mountInAct(render, <PatchView />);   // when the page reads as it mounts
//
// The page stands where renderer/app/index.tsx puts it: inside the query client, the
// tooltip provider and History's kept lists, with the Toaster and the ConfirmHost beside
// it, so a toast or a confirm is on the screen the test reads. Those two are drawn into the
// body: `container` holds the page alone. A provider the app gains is added here, and
// app-providers.test.tsx is red until it is. A test that needs a router puts one inside
// what it renders: which routes there are is its own.
//
// Testing Library comes from here too. Its `screen`, Radix's layout effects and
// react-query's "am I a server" are all settled when the module is first loaded, and
// wrongly without a DOM, so they are loaded by the call and it refuses when there is none.
// Importing this file loads none of them, so import it at the top: the hook that ends each
// test is put in by the import, and one put in by an import inside a test ends only that test.
//
// EVERY TEST HAS A CLIENT OF ITS OWN, with the operator app's settings (router.tsx), so
// `client()` is called where it is used and not kept. When a test ends its tree is
// unmounted, what that started has a turn to finish, and the client is emptied and put
// aside: a read still out is dropped, and a save answered later writes to a client no test
// reads. Within a test the cache outlives a page that is left, as it does in the app; a
// reload is `client().clear()`. The one setting that is not the app's is gcTime: nothing
// is collected, because the app's five-minute timer would hold the test process open, and
// no test runs that long. A describe's own afterEach runs before all this, with the page
// still up: put a reset the page would notice in an afterEach at the top of the file.
//
// WHERE THE APP DIFFERS. A display (renderer/main/router.tsx) retries a failed read three
// times and reads again on focus, and a test about that sets it on the client itself. The
// operator app also keeps the stage state in its client: a test about that calls
// shareStageState(client()). StrictMode is left out, as it does nothing in the built app.

import type { QueryClient } from "@tanstack/react-query";
import type { RenderHookResult, RenderResult } from "@testing-library/react";
import { afterEach } from "node:test";
import type { ComponentType, ReactNode } from "react";

import { settle } from "../test-dom.js";

type TestingLibrary = typeof import("@testing-library/react");

export interface AppProviders extends Omit<TestingLibrary, "render" | "renderHook"> {
  /** The running test's client, which the page reads through: read its cache, seed it, invalidate it. */
  client: () => QueryClient;
  /** Draw `page` as the app does. The result's `rerender` keeps the providers. */
  render: (page: ReactNode) => RenderResult;
  /** A hook, called from inside the same providers. */
  renderHook: <R, P>(hook: (props: P) => R, options?: { initialProps?: P }) => RenderHookResult<R, P>;
  /** The providers alone, for a fixture that hands its callers an element. */
  Providers: ComponentType<{ children?: ReactNode }>;
}

let loaded: Promise<AppProviders> | undefined;

/** What ends a test, once there is something to end. */
let finish = async (): Promise<void> => {};
// Here and not in load(): the first call may be made inside a test, whose hooks go with it.
afterEach(() => finish());

/** The providers for this file: the same ones however often it is called. After installDom. */
export async function appProviders(): Promise<AppProviders> {
  if (typeof document === "undefined") throw new Error("appProviders: there is no DOM yet: call installDom() or installRenderDom() first");
  return (loaded ??= load());
}

async function load(): Promise<AppProviders> {
  const testing = await import("@testing-library/react");
  const { createPortal } = await import("react-dom");
  const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
  const { TooltipProvider } = await import("../components/ui/tooltip-provider.js");
  const { Toaster } = await import("../components/ui/toast.js");
  const { ConfirmHost } = await import("../components/ui/confirm-dialog.js");
  const { HistoryShownProvider } = await import("../settings/sections/history-shown.js");

  const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false, gcTime: Infinity } } });
  let current = newClient();

  const AroundPage = ({ children }: { children?: ReactNode }) => (
    <TooltipProvider>
      <HistoryShownProvider>{children}</HistoryShownProvider>
    </TooltipProvider>
  );
  const Providers = ({ children }: { children?: ReactNode }) => (
    <QueryClientProvider client={current}>
      <AroundPage>{children}</AroundPage>
    </QueryClientProvider>
  );
  // The two hosts are beside the tooltip provider, as in the app, and not inside it.
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={current}>
      <AroundPage>{children}</AroundPage>
      {createPortal(
        <>
          <Toaster />
          <ConfirmHost />
        </>,
        document.body,
      )}
    </QueryClientProvider>
  );

  finish = async () => {
    testing.cleanup();
    await settle();
    current.clear();
    current = newClient();
  };

  return {
    ...testing,
    client: () => current,
    Providers,
    render: (page) => testing.render(page, { wrapper }),
    renderHook: (hook, options) => testing.renderHook(hook, { ...options, wrapper }),
  };
}
