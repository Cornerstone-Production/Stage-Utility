// css-color.ts — the CSS colours this app stores, read as numbers: the grammar
// the picker parses and the server holds a saved colour to, in one place.
//
// Lives in main/types: the renderer's picker (color-math.ts) and the server's
// saved-colours route both ask it.

export interface Rgba {
  r: number;
  g: number;
  b: number;
  /** 0..1. Anything below 1 is what the native input could never express. */
  a: number;
}

/** `n` held to lo..hi. */
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));
/** `n` as a colour channel: a whole number 0..255. */
export const byte = (n: number) => clamp(Math.round(n), 0, 255);

/** Longest colour text kept: `rgba(255, 255, 255, 0.333)` with room to spare. */
export const MAX_COLOR_LENGTH = 64;

/**
 * Any CSS colour this app stores, as numbers.
 *
 * Handles what the styles actually contain — #rgb, #rrggbb, #rrggbbaa, rgb(),
 * rgba() — and nothing else. A named colour or a var() reference is NOT parsed:
 * they cannot be resolved without a document, and guessing would show the
 * operator a colour that is not the one on screen. Those return null, and the
 * caller decides what to show instead.
 */
export function parseColor(input: string | null | undefined): Rgba | null {
  if (!input) return null;
  const v = input.trim();

  const m3 = /^#([0-9a-f])([0-9a-f])([0-9a-f])$/i.exec(v);
  if (m3) return { r: parseInt(m3[1] + m3[1], 16), g: parseInt(m3[2] + m3[2], 16), b: parseInt(m3[3] + m3[3], 16), a: 1 };

  const m6 = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(v);
  if (m6) {
    return {
      r: parseInt(m6[1], 16),
      g: parseInt(m6[2], 16),
      b: parseInt(m6[3], 16),
      a: m6[4] === undefined ? 1 : parseInt(m6[4], 16) / 255,
    };
  }

  const fn = /^rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+%?))?\s*\)$/i.exec(v);
  if (fn) {
    const rawA = fn[4];
    const a = rawA === undefined ? 1 : rawA.endsWith("%") ? Number(rawA.slice(0, -1)) / 100 : Number(rawA);
    return {
      r: byte(Number(fn[1])),
      g: byte(Number(fn[2])),
      b: byte(Number(fn[3])),
      a: Number.isFinite(a) ? clamp(a, 0, 1) : 1,
    };
  }
  return null;
}

/** A colour a save keeps: text of at most MAX_COLOR_LENGTH characters that parseColor reads. */
export function isColorText(v: unknown): v is string {
  return typeof v === "string" && v.length <= MAX_COLOR_LENGTH && parseColor(v) !== null;
}
