import { contrastRatio } from "./icon-ink";

// Applies the themeable brand accent (from Branding → Accent color) to the
// root as `--brand-accent`. The whole accent ramp (hover/active/focus, both
// themes) derives from this via color-mix in styles.css, so setting one var
// re-themes the app. Null/invalid → remove the override → the CSS default wins.
//
// `--brand-accent-set` carries the SAME value and exists only to be absent: the
// CSS default for --brand-accent differs by theme, and a kiosk surface embedded
// in the light app needs to know whether the operator picked a colour (use it,
// as the real kiosk does) or not (use the dark default, as the real kiosk does).
// A custom property cannot tell an inline value from a default, so this says so.
//
// The text and icons drawn ON the accent (--su-on-accent) follow the pick the same
// way, because no one colour reads on every accent: white on a light blue is 2.6:1.
// CSS cannot choose between two colours by contrast on a browser a Pi can run, so
// the choice is made here. `--brand-on-accent-set` is its twin of --brand-accent-set,
// for the surface that falls back to the light default's own white.

// Hover and press move the accent away from that text (--su-accent-shift is the mix
// target), so every state reads at least as well as rest.

/** The accents Branding offers as swatches; any #rrggbb can be picked as well. */
export const ACCENT_PRESETS = ["#2e6691", "#3b82a6", "#5b9bd8", "#6e56cf", "#0d9488", "#c2410c"];

/** Pure white or pure black, whichever is at least 4.5:1 on `accent` (the two ratios multiply to 21, so one always is). */
export function onAccent(accent: string): string {
  return contrastRatio("#ffffff", accent) >= contrastRatio("#000000", accent) ? "#ffffff" : "#000000";
}

export function applyAccentVar(accentColor: string | null | undefined): void {
  const el = document.documentElement;
  if (accentColor && /^#[0-9a-fA-F]{6}$/.test(accentColor)) {
    const on = onAccent(accentColor);
    el.style.setProperty("--brand-accent", accentColor);
    el.style.setProperty("--brand-accent-set", accentColor);
    el.style.setProperty("--su-on-accent", on);
    el.style.setProperty("--su-accent-shift", on === "#ffffff" ? "black" : "white");
    el.style.setProperty("--brand-on-accent-set", on);
  } else {
    el.style.removeProperty("--brand-accent");
    el.style.removeProperty("--brand-accent-set");
    el.style.removeProperty("--su-on-accent");
    el.style.removeProperty("--su-accent-shift");
    el.style.removeProperty("--brand-on-accent-set");
  }
}
