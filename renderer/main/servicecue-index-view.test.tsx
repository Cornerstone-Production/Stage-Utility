// servicecue-index-view.test.tsx — the ServiceCue launcher: its empty messages, and the
// brand image and heading on the chromeless page.
//
// The launcher's two empty messages are ways forward, not dead ends (design review
// finding 5): "Connect Planning Center" links to Integrations, and "Choose them on the
// ServiceCue layouts page, under Landing page" links to the layouts page with Landing page
// open. Edit layouts sits centred under a centred message and stays at the left under the
// list.
//
// The chromeless /servicecue (and the public page, the same component) draws the Branding
// page's empty slot image above the list, else the app logo. With an image drawn, the
// visible heading goes; with none, or one that cannot load, the heading stays at the top.
// The operator's copy at /servicecue/manage sits in the shell and draws neither. jsdom
// loads no images, so `Image` is replaced with one whose load each test decides.
//
// NOT unit-tested here, and driven in a browser instead (jsdom loads no stylesheet): that
// the message and the link are actually centred, how it wraps at 390px, the image's size
// at phone and desktop widths, and that a monochrome image is visible on the dark theme.
//
// NOTHING BELOW PASSES A DOM NODE AS AN ASSERT OPERAND.

import { strict as assert } from "node:assert";
import { after, afterEach, test } from "node:test";

import { FakeEventSource } from "../test-fixtures/fake-event-source.js";
import { eventually, installRenderDom, settle, unmountAndTeardown, resetClientCaches } from "../test-dom.js";
import { ok, stubFetchWithLog } from "../test-fixtures/fetch-log.js";

const teardown = installRenderDom();
(globalThis as unknown as { EventSource: unknown }).EventSource = FakeEventSource;

// What each image address does when loaded: its size, or "fail". An address not listed never answers.
const images = new Map<string, { w: number; h: number } | "fail">();
class FakeImage {
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  naturalWidth = 0;
  naturalHeight = 0;
  #src = "";
  get src(): string {
    return this.#src;
  }
  set src(value: string) {
    this.#src = value;
    const result = images.get(value);
    setTimeout(() => {
      if (result === undefined) return;
      if (result === "fail") return this.onerror?.();
      this.naturalWidth = result.w;
      this.naturalHeight = result.h;
      this.onload?.();
    }, 0);
  }
}
(globalThis as unknown as { Image: unknown }).Image = FakeImage;


const { render, renderHook, screen, cleanup } = await import("@testing-library/react");
const React = await import("react");
const { ServiceCueIndex } = await import("./servicecue-index-view.js");
const { useImageLoad } = await import("../lib/use-image-load.js");
const { TooltipProvider } = await import("../components/ui/index.js");

after(() => unmountAndTeardown(cleanup, teardown));
afterEach(async () => {
  cleanup();
  images.clear();
  await resetClientCaches();
});

type Brand = { emptySlotLogo?: string | null; appLogo?: string | null; appLogoMonochrome?: boolean };
function stub(setup: { pcoConfigured: boolean; shown: string[]; brand?: Brand }) {
  return stubFetchWithLog((url) => {
    if (url.includes("/api/state")) return ok({ pcoConfigured: setup.pcoConfigured, appLogoMonochrome: false, ...setup.brand });
    if (url.includes("/api/service-types")) return ok([{ id: "st1", name: "Weekend" }]);
    if (url.includes("/api/servicecue/layouts")) return ok([]);
    if (url.includes("/api/servicecue/config")) return ok({ serviceTypeIds: setup.shown });
    return ok({});
  });
}
async function mount(standalone = false): Promise<void> {
  // The optional props object defeats createElement's inference; the cast names the one prop.
  const Index = ServiceCueIndex as (props: { standalone?: boolean }) => ReturnType<typeof ServiceCueIndex>;
  render(React.createElement(TooltipProvider, null, React.createElement(Index, { standalone })));
  for (let i = 0; i < 3; i++) await settle();
}
const hrefOf = (name: RegExp) => screen.getByRole("link", { name }).getAttribute("href");

test("Planning Center not connected: Connect Planning Center links to Integrations, and Edit layouts is centred", async () => {
  const f = stub({ pcoConfigured: false, shown: [] });
  try {
    await mount();
    await eventually(() => assert.equal(hrefOf(/^Connect Planning Center$/), "/settings/integrations"));
    assert.match(document.body.textContent ?? "", /Connect Planning Center to use ServiceCue\./);
    assert.match(screen.getByRole("link", { name: "Edit layouts" }).className, /\bself-center\b/);
  } finally {
    f.restore();
  }
});

test("no service types enabled: the sentence links to the layouts page with Landing page open", async () => {
  const f = stub({ pcoConfigured: true, shown: [] });
  try {
    await mount();
    await eventually(() => assert.equal(hrefOf(/^Choose them on the ServiceCue layouts page, under Landing page\.$/), "/servicecue/presets#landing"));
    assert.match(document.body.textContent ?? "", /No service types enabled\. Choose them/);
    assert.match(screen.getByRole("link", { name: "Edit layouts" }).className, /\bself-center\b/);
  } finally {
    f.restore();
  }
});

test("with service types listed, Edit layouts stays at the left and no message links appear", async () => {
  const f = stub({ pcoConfigured: true, shown: ["st1"] });
  try {
    await mount();
    await eventually(() => assert.equal(!!screen.queryByText("Weekend"), true));
    const cls = screen.getByRole("link", { name: "Edit layouts" }).className;
    assert.match(cls, /\bself-start\b/);
    assert.doesNotMatch(cls, /self-center/);
    assert.equal(!!screen.queryByRole("link", { name: /Connect Planning Center/ }), false);
  } finally {
    f.restore();
  }
});

test("while the service types are still loading, Edit layouts is already at the left, so it does not jump when the rows arrive", async () => {
  // The spinner is not a message: the link was centred under it and moved left with the list.
  const real = globalThis.fetch;
  const f = stubFetchWithLog((url) => {
    if (url.includes("/api/state")) return ok({ pcoConfigured: true });
    if (url.includes("/api/service-types")) return new Promise(() => {});
    return ok([]);
  });
  try {
    render(React.createElement(TooltipProvider, null, React.createElement(ServiceCueIndex)));
    for (let i = 0; i < 4; i++) await settle();
    const cls = screen.getByRole("link", { name: "Edit layouts" }).className;
    assert.match(cls, /\bself-start\b/);
    assert.doesNotMatch(cls, /self-center/);
  } finally {
    f.restore();
    globalThis.fetch = real;
  }
});

// ── The brand image and the heading ───────────────────────────────────────────

const EMPTY = "/branding-images/0123456789abcdef.png";
const LOGO = "/branding-images/fedcba9876543210.svg";
const LEDE = "Pick a service and a layout to open its rundown.";

const brand = (b: Brand) => stub({ pcoConfigured: true, shown: ["st1"], brand: b });
/** The chromeless page (or the shell's copy), once its one row is listed. */
async function mountListed(standalone = true): Promise<void> {
  await mount(standalone);
  await eventually(() => assert.equal(!!screen.queryByText("Weekend"), true));
}
/** The drawn image's markup, or null when none is drawn. */
const logoHtml = (): string | null => document.querySelector("[data-landing-logo]")?.outerHTML ?? null;
const headingClass = (): string => screen.getByRole("heading", { name: "ServiceCue" }).className;
const ledeShown = (): boolean => (document.body.textContent ?? "").includes(LEDE);

test("the empty slot image is drawn above the list, recoloured to the theme, and the heading is only for screen readers", async () => {
  images.set(EMPTY, { w: 300, h: 100 });
  images.set(LOGO, { w: 100, h: 100 });
  const f = brand({ emptySlotLogo: EMPTY, appLogo: LOGO, appLogoMonochrome: false });
  try {
    await mountListed();
    await eventually(() => assert.notEqual(logoHtml(), null));
    const html = logoHtml() ?? "";
    // The empty slot image wins over the app logo, and is always one colour, as on a slot.
    assert.match(html, /mask-image: url\(&quot;\/branding-images\/0123456789abcdef\.png&quot;\)/);
    assert.doesNotMatch(html, /fedcba9876543210/);
    assert.match(html, /aspect-ratio: 3/);
    assert.match(headingClass(), /\bsr-only\b/);
    assert.equal(ledeShown(), false);
    // The list still works under it.
    assert.equal(screen.getByRole("link", { name: "Open Weekend" }).getAttribute("href")?.startsWith("/servicecue/weekend/"), true);
  } finally {
    f.restore();
  }
});

test("no empty slot image: the app logo is drawn instead, as uploaded when it is not set to recolour", async () => {
  images.set(LOGO, { w: 100, h: 100 });
  const f = brand({ emptySlotLogo: null, appLogo: LOGO, appLogoMonochrome: false });
  try {
    await mountListed();
    await eventually(() => assert.notEqual(logoHtml(), null));
    assert.match(logoHtml() ?? "", /<img[^>]+src="\/branding-images\/fedcba9876543210\.svg"/);
    assert.match(headingClass(), /\bsr-only\b/);
  } finally {
    f.restore();
  }
});

test("a recolouring app logo is drawn in the theme's colour", async () => {
  images.set(LOGO, { w: 100, h: 100 });
  const f = brand({ emptySlotLogo: null, appLogo: LOGO, appLogoMonochrome: true });
  try {
    await mountListed();
    await eventually(() => assert.notEqual(logoHtml(), null));
    assert.match(logoHtml() ?? "", /mask-image: url\(&quot;\/branding-images\/fedcba9876543210\.svg&quot;\)/);
  } finally {
    f.restore();
  }
});

test("no image set: nothing is drawn, and the heading and its line stay at the top", async () => {
  const f = brand({ emptySlotLogo: null, appLogo: null });
  try {
    await mountListed();
    assert.equal(logoHtml(), null);
    assert.doesNotMatch(headingClass(), /sr-only/);
    assert.match(headingClass(), /\btext-title2\b/);
    assert.equal(ledeShown(), true);
  } finally {
    f.restore();
  }
});

test("an image that fails to load leaves no broken image and no gap, and the heading comes back", async () => {
  images.set(EMPTY, "fail");
  const f = brand({ emptySlotLogo: EMPTY, appLogo: null });
  try {
    await mountListed();
    await eventually(() => assert.equal(ledeShown(), true));
    assert.equal(logoHtml(), null);
    assert.equal(document.querySelectorAll("img").length, 0);
    assert.doesNotMatch(headingClass(), /sr-only/);
  } finally {
    f.restore();
  }
});

test("the operator's copy in the shell draws neither the image nor a heading", async () => {
  images.set(EMPTY, { w: 100, h: 100 });
  const f = brand({ emptySlotLogo: EMPTY, appLogo: null });
  try {
    await mountListed(false);
    for (let i = 0; i < 3; i++) await settle();
    assert.equal(logoHtml(), null);
    assert.equal(!!screen.queryByRole("heading", { name: "ServiceCue" }), false);
  } finally {
    f.restore();
  }
});

test("until the state answers, a branded page draws neither the heading nor an image, so nothing flashes", async () => {
  const real = globalThis.fetch;
  const f = stubFetchWithLog((url) => {
    if (url.includes("/api/state")) return new Promise(() => {});
    return ok([]);
  });
  try {
    await mount(true);
    assert.equal(ledeShown(), false);
    assert.match(headingClass(), /\bsr-only\b/);
    assert.equal(logoHtml(), null);
  } finally {
    f.restore();
    globalThis.fetch = real;
  }
});

test("while the image is still loading, neither it nor the heading is drawn", async () => {
  // EMPTY is given no answer, so its load never settles.
  const f = brand({ emptySlotLogo: EMPTY, appLogo: null });
  try {
    await mountListed();
    assert.equal(logoHtml(), null);
    assert.equal(ledeShown(), false);
    assert.match(headingClass(), /\bsr-only\b/);
  } finally {
    f.restore();
  }
});

test("an image's load is keyed by its address: a new address is loading, never the last one's result", async () => {
  images.set(LOGO, { w: 300, h: 100 });
  const { result, rerender } = renderHook(({ src }: { src: string }) => useImageLoad(src), { initialProps: { src: LOGO } });
  await eventually(() => assert.equal(result.current.status, "loaded"));
  rerender({ src: EMPTY });
  assert.equal(result.current.status, "loading");
});
