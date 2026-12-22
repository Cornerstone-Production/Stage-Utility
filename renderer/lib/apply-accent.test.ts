// applyAccentVar sets the Branding accent on the root, and says whether it was
// PICKED. --brand-accent has a CSS default per theme, so it is always present;
// a kiosk surface in the light app cannot tell a pick from a default by reading
// it. --brand-accent-set is present exactly when the operator picked one.

import { strict as assert } from "node:assert";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import postcss from "postcss";

import { installDom } from "../test-dom.js";

const teardown = installDom();
after(() => teardown());

const { ACCENT_PRESETS, applyAccentVar, onAccent } = await import("./apply-accent.js");
const { contrastRatio } = await import("./icon-ink.js");
const root = () => document.documentElement.style;

test("a picked accent sets both the accent and the marker that it was picked", () => {
  applyAccentVar("#2e6691");
  assert.equal(root().getPropertyValue("--brand-accent"), "#2e6691");
  assert.equal(root().getPropertyValue("--brand-accent-set"), "#2e6691");
});

test("clearing it removes both, so the CSS defaults win and the marker is absent", () => {
  applyAccentVar("#2e6691");
  applyAccentVar(null);
  assert.equal(root().getPropertyValue("--brand-accent"), "");
  assert.equal(root().getPropertyValue("--brand-accent-set"), "");
  assert.equal(root().getPropertyValue("--su-on-accent"), "");
  assert.equal(root().getPropertyValue("--brand-on-accent-set"), "");
});

test("an invalid colour is treated as none", () => {
  applyAccentVar("#2e6691");
  applyAccentVar("blue");
  assert.equal(root().getPropertyValue("--brand-accent"), "");
  assert.equal(root().getPropertyValue("--brand-accent-set"), "");
});

// Text on the accent. White on the dark theme's default #6aa6df was 2.58:1, and no
// one colour reads on every accent the operator can pick, so the colour on the
// accent is chosen from the accent. jsdom loads no stylesheet, so the CSS defaults
// are read from styles.css; the picked path runs applyAccentVar for real.
describe("text on the accent reads at 4.5:1", () => {
  const CSS = postcss.parse(readFileSync(new URL("../styles.css", import.meta.url), "utf8"));
  const decl = (selector: string, prop: string): string => {
    let value: string | undefined;
    CSS.walkRules(selector, (rule) => rule.walkDecls(prop, (d) => { value = d.value; }));
    assert.ok(value, `${selector} declares no ${prop}`);
    return value;
  };

  test("the default accent of each theme, against its default on-accent", () => {
    const light = contrastRatio(decl(":root", "--su-on-accent"), decl(":root", "--brand-accent"));
    const dark = contrastRatio(decl(".dark", "--su-on-accent"), decl(".dark", "--brand-accent"));
    assert.ok(light >= 4.5, `light default is ${light.toFixed(2)}:1`);
    assert.ok(dark >= 4.5, `dark default is ${dark.toFixed(2)}:1`);
  });

  test("every preset, through the colour applyAccentVar sets", () => {
    for (const hex of ACCENT_PRESETS) {
      applyAccentVar(hex);
      const on = root().getPropertyValue("--su-on-accent");
      const ratio = contrastRatio(on, hex);
      assert.ok(ratio >= 4.5, `${hex} with ${on} is ${ratio.toFixed(2)}:1`);
      assert.equal(root().getPropertyValue("--brand-on-accent-set"), on);
    }
    applyAccentVar(null);
  });

  test("any accent at all, including the ones a luminance cutoff gets wrong", () => {
    for (const hex of ["#000000", "#ffffff", "#777777", "#3b82a6", "#808080", "#ff0000", "#00ff00", "#0000ff"]) {
      const ratio = contrastRatio(onAccent(hex), hex);
      assert.ok(ratio >= 4.5, `${hex} is ${ratio.toFixed(2)}:1`);
    }
  });

  test("the dark default stays neutral grey (R=G=B), as every dark surface does", () => {
    const [, r, g, b] = /^#(..)(..)(..)$/.exec(decl(".dark", "--su-on-accent")) ?? [];
    assert.ok(r && r === g && g === b, "dark --su-on-accent is not R=G=B");
  });

  // Hover and press. The state colours are CSS color-mix() of the accent toward
  // --su-accent-shift, which applyAccentVar sets beside --su-on-accent. jsdom
  // computes no color-mix, so the percentages are read from styles.css, the target
  // from the real applyAccentVar, and the sRGB interpolation (what color-mix(in srgb)
  // does to gamma-encoded channels) is the one line below.
  const hex2 = (n: number) => Math.round(n).toString(16).padStart(2, "0");
  const mix = (hex: string, target: string, pct: number): string => {
    const t = target === "white" ? 255 : 0;
    const c = [1, 3, 5].map((k) => Number.parseInt(hex.slice(k, k + 2), 16) * (1 - pct / 100) + t * (pct / 100));
    return `#${c.map(hex2).join("")}`;
  };
  const pct = (theme: ":root" | ".dark", prop: string) => Number(/ (\d+)%\)$/.exec(decl(theme, prop))?.[1]);
  const shiftOf = () => root().getPropertyValue("--su-accent-shift");

  function statesRead(hex: string): string[] {
    applyAccentVar(hex);
    const on = root().getPropertyValue("--su-on-accent");
    const bad: string[] = [];
    for (const theme of [":root", ".dark"] as const) {
      for (const [state, prop] of [["rest", ""], ["hover", "--su-accent-hover"], ["pressed", "--su-accent-active"]] as const) {
        const bg = prop ? mix(hex, shiftOf(), pct(theme, prop)) : hex;
        const ratio = contrastRatio(on, bg);
        if (ratio < 4.5) bad.push(`${hex} ${theme === ".dark" ? "dark" : "light"} ${state} ${ratio.toFixed(2)}:1`);
      }
    }
    applyAccentVar(null);
    return bad;
  }

  test("#2e6691 in dark reads on hover and on pressed (was 4.53 and 3.49)", () => {
    assert.deepEqual(statesRead("#2e6691"), []);
  });

  test("the default accent of each theme moves away from its text", () => {
    assert.equal(decl(":root", "--su-accent-shift"), "black", "light default text is white, so states darken");
    assert.equal(decl(".dark", "--su-accent-shift"), "white", "dark default text is black, so states lighten");
  });

  test("a 72-accent grid, in both themes, reads at rest, hover and pressed", () => {
    const hslHex = (h: number, s: number, l: number) => {
      const a = (s / 100) * Math.min(l / 100, 1 - l / 100);
      const f = (n: number) => { const k = (n + h / 30) % 12; return (l / 100 - a * Math.max(-1, Math.min(k - 3, 9 - k, 1))) * 255; };
      return `#${hex2(f(0))}${hex2(f(8))}${hex2(f(4))}`;
    };
    const failures: string[] = [];
    let n = 0;
    for (const l of [30, 42, 54, 66, 72, 80]) {
      for (let i = 0; i < 12; i++) {
        n++;
        failures.push(...statesRead(hslHex(i * 30 + 8, l > 70 ? 62 : 58, l)));
      }
    }
    assert.equal(n, 72);
    assert.deepEqual(failures, []);
  });

  // The seam the tokens cannot enforce: a component that names white (or black)
  // beside bg-accent never reads the token. Whole-file scan of every class string
  // that puts bg-accent on an element; an exact list, empty because there are none.
  test("no element puts a literal text colour on bg-accent", () => {
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.tsx?$/.test(e.name) && !/\.test\./.test(e.name)) files.push(full);
      }
    };
    walk(fileURLToPath(new URL("..", import.meta.url)));
    const offenders: string[] = [];
    for (const file of files.sort()) {
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        const solid = /(?:^|[\s"'`:])(?:hover:|data-\[[^\]]+\]:)?bg-accent(?![\w/-])/.test(line);
        if (solid && /(?:^|[\s"'`:])(?:hover:)?text-(?:white|black)\b/.test(line)) offenders.push(`${file.split("/renderer/")[1]}:${i + 1}`);
      });
    }
    assert.deepEqual(offenders, []);
  });
});
