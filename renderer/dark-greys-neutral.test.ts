import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// The dark theme's greys are strictly R=G=B. A grey with any blue bias reads
// "blueish" beside the neutral app shell (STYLE_GUIDE.md, avoid purple). The
// text greys were #ededf0 / #9a9aa2 / #63636b, which are R=G<B.
//
// This parses the colour DECLARATIONS inside every top-level `.dark { ... }` block
// of styles.css, so a comment naming a value cannot satisfy it. Only tokens that
// hold a hex or rgb()/rgba() literal are read; var(), color-mix() and the like
// derive from something else.

const CSS = readFileSync(join(fileURLToPath(new URL("./", import.meta.url)), "styles.css"), "utf8");

// Accent and status colours are themeable or semantic, not greys.
const NOT_GREY = new Set(["--brand-accent"]);

function darkBlocks(css: string): string[] {
  const stripped = css.replace(/\/\*[\s\S]*?\*\//g, "");
  const out: string[] = [];
  const re = /(^|\})\s*\.dark\s*\{([^}]*)\}/g;
  for (let m; (m = re.exec(stripped)); ) out.push(m[2]);
  return out;
}

function rgbOf(value: string): [number, number, number] | null {
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16)) as [number, number, number];
  const short = /^#([0-9a-f]{3})$/i.exec(value);
  if (short) return [0, 1, 2].map((i) => parseInt(short[1][i] + short[1][i], 16)) as [number, number, number];
  const fn = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i.exec(value);
  if (fn) return [Number(fn[1]), Number(fn[2]), Number(fn[3])];
  return null;
}

const TOKENS = new Map<string, [number, number, number]>();
for (const body of darkBlocks(CSS)) {
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    const rgb = rgbOf(m[2].trim());
    if (rgb && !NOT_GREY.has(m[1])) TOKENS.set(m[1], rgb);
  }
}

// Sorted, one per line: a new dark colour token has to be added here on purpose.
const CHECKED = [
  "--su-bg",
  "--su-fg",
  "--su-fg-faint",
  "--su-fg-muted",
  "--su-fg-soft",
  "--su-fg-strong",
  "--su-fg-subtle",
  "--su-line",
  "--su-line-strong",
  "--su-on-accent",
  "--su-plot-grid",
  "--su-plot-ink",
  "--su-plot-label",
  "--su-plot-paper",
  "--su-popover",
  "--su-rail",
  "--su-surface",
  "--su-surface-raised",
];

test("the dark theme's colour tokens are exactly this list", () => {
  assert.deepEqual([...TOKENS.keys()].sort(), CHECKED);
});

test("every dark grey is strictly R=G=B", () => {
  const biased = [...TOKENS].filter(([, [r, g, b]]) => !(r === g && g === b)).map(([k, v]) => `${k} rgb(${v.join(",")})`);
  assert.deepEqual(biased, [], `blue-biased dark greys: ${biased.join("; ")}`);
});
