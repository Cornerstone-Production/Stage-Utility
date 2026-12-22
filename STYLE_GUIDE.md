# Stage Utility — Design & Style Guide

> What the interface does now, grounded in file references. Read this before adding
> a screen, so a new surface matches the ones beside it.

The overhaul unified two previously disconnected visual systems (the kiosk's
hardcoded hex/opacity vs. the settings' Radix scales) onto **one semantic token
layer** (`--su-*`), swapped the type system to **IBM Plex** (all-sans, mono for
numerals), made the **brand accent themeable** from a single hex, and introduced a
**material/elevation ramp** (`.su-card` / `.su-card-live`) that is Pi-safe. Semantic
status colors (live green / over red / caution amber) are kept deliberately separate
from the brand accent.

---

## 1. Two worlds

The app renders two visually distinct surfaces from one codebase. They now share a
token layer, a type system, and a material — so they read as one product in two
registers rather than two apps.

| | **Kiosk / Display** | **Settings / Admin** |
|---|---|---|
| Where | Stage monitors, `/`, `/display-N`, `/servicecue` | Settings window (`settings-window.html`) |
| Entry | `index.html` (`.kiosk` on `<html>`) → `renderer/main/*` | `settings-window.html` → `renderer/settings/*` |
| Theme | **Always dark**, fixed (`.kiosk` token overrides) | **Light or dark**, user-toggleable (`.dark`) |
| Type sizing | **Responsive** (`clamp()`, `vmin`, fractions of canvas height) | **Fixed** px / Apple-HIG utility classes |
| Density | Spacious, legible-at-distance | Compact, information-dense |
| Aesthetic | Confidence-monitor: near-black stage, live state leads | Cursor/Claude/Linear-restraint admin, form-first |

Both draw color from the same `--su-*` semantic tokens (resolved per world), the same
IBM Plex families, the Apple-HIG size scale, Lucide icons, and the `.su-card`
material.

---

## 2. Foundations

### 2.1 Tailwind

- **Tailwind v4** (`@tailwindcss/vite`), configured **in CSS** — no
  `tailwind.config.js`. The theme lives in an `@theme { … }` block in
  `renderer/styles.css`. Class scanning is Tailwind's automatic source detection
  from the repo root; there are no `@source` globs.
- Class merging uses **`cn()`** (`renderer/lib/cn.ts` = `clsx` + `tailwind-merge`).
- Standard breakpoints; the app hinges mobile↔desktop on **`sm:` (640px)** (plus `max-sm:`).

### 2.2 Type system — IBM Plex

Self-hosted via `@fontsource` (woff2 bundled into `dist` at build; no runtime CDN, so
kiosks stay on a closed LAN). Imported at the top of `renderer/styles.css`:

- **IBM Plex Sans** (`--font-sans`) — the entire UI: body, labels, headings.
  Weights 400/500/600 loaded. **All-sans: there is no serif in-app.**
- **IBM Plex Mono** (`--font-mono`) — every numeric / instrument readout: clock,
  countdown, SPL, RF, tables, timers. Weights 400/500/600.

`font-title` is a utility (in `@layer utilities`) that now maps to **IBM Plex Sans**
(the name is kept to avoid call-site churn; pair with `font-semibold` where a heading
needs emphasis). There is no separate display/brand face.

**Apple-HIG size scale** (utility classes in `renderer/styles.css`, `size / line-height`):

| Class | Size / LH | Notes |
|---|---|---|
| `text-large-title` | 34 / 41 | |
| `text-title1` | 28 / 34 | |
| `text-title2` | 22 / 28 | |
| `text-title3` | 20 / 25 | section headings |
| `text-headline` | 17 / 22, **600** | strong label |
| `text-body` | 17 / 22 | |
| `text-callout` | 16 / 21 | |
| `text-subheadline` | 15 / 20 | |
| `text-footnote` | 13 / 18 | form workhorse (inputs, buttons, field labels) |
| `text-caption1` | 12 / 16 | metadata |
| `text-caption2` | 11 / 13 | tiny / uppercase micro-labels |

**Kiosk sizing is fluid:** hero readouts use `clamp()` + `vmin` (e.g. the stage
countdown `clamp(1.4rem,6vmin,3rem)` in Plex Mono; see `stage-display-view.tsx`), and
custom-layout objects size as a **fraction of canvas height** so a layout renders
identically at any resolution. Numeric readouts use `font-mono` + `tabular-nums`.

### 2.3 Color — the `--su-*` semantic token layer

Color flows through **one semantic token layer**, defined in `renderer/styles.css` and
exposed to Tailwind via `@theme` (which generates the utilities `bg-surface`,
`text-fg`, `text-fg-muted`, `border-line`, `bg-accent`, `ring-focus`, `bg-live-9`,
`text-live-11`, `bg-danger-9`, `text-warn-11`, `bg-ok-9`, `text-info-11`, …).

The two-tier structure:

- **Tier 1 — primitives.** The Radix color scales are imported and mapped into
  Tailwind. **Neutral = Radix `slate`** (a subtly cool, blue-tinted gray — the
  AV/instrument register, *not* warm cream). Slate is aliased onto the `--color-gray-*`
  names so existing `gray-*` utilities go cool-neutral in one place, no call-site churn.
  Blue/green/red/yellow/amber round out the palette. A couple of brand
  primitives (`--live-9: #22c55e` emerald, `--live-11: #86efac`) sit here too.
- **Tier 2 — semantic vars** (`--su-*`), the layer everything actually consumes:

| Token | Role |
|---|---|
| `--su-bg` / `--su-surface` / `--su-surface-raised` | app / card / raised surfaces |
| `--su-line` / `--su-line-strong` | hairline / control borders |
| `--su-fg` / `-muted` / `-subtle` / `-faint` | text hierarchy (primary → faint) |
| `--su-fg-strong` / `--su-fg-soft` | the rundown's two extra steps: brightest ink (notes) and 82% (Clock, Time) |
| `--su-accent` / `-hover` / `-active` | brand accent and its hover / active states |
| `--su-on-accent` (`text-on-accent`) | text and icons drawn **on** the accent: white on the light default, black on the dark one, and for a picked accent whichever of the two reads at 4.5:1 or better. Never `text-white` beside `bg-accent` |
| `--su-accent-text` | the accent lifted 45% toward white, for accent-coloured **text on a dark ground** only |
| `--su-accent-soft` / `-hover` / `-active` / `-line` / `-fg` | the soft accent (Button `soft`): the accent at 14 / 22 / 30% as a fill, at 30% as an inset line, and its text: the accent on light, `--su-accent-text` in `.dark` and `.kiosk` |
| `--su-focus` | focus ring (= brand accent) |
| `--su-field` | input / control fill |
| `--su-fill` / `-hover` / `-active` | interaction fill (ghost / filled) |
| `--su-live-9` / `-11` | **live / on-pace** (green) |
| `--su-danger-9` / `-11` | **over / error** (red) |
| `--su-warn-9` / `-11` | **caution** (amber) — over-time, warnings. NOT unsaved: see below |
| `--su-ok-*`, `--su-info-*` | success / informational |

**Only declared steps exist.** The status families (`live`, `danger`, `warn`, `ok`,
`info`) declare steps 9 and 11 and nothing else, `accent` declares no numbered step
(`text-accent`, `hover:text-accent-hover`), and the Radix scales declare 1–12 as
utilities. Only gray and amber also declare the alpha steps `a1`–`a12` as utilities;
`--blue-a1`… are not loaded at all. Tailwind's own palette
(`bg-red-500`) also compiles, and nothing in the app uses it. A tint is the status
fill at an opacity: `border-danger-9/30 bg-danger-9/12`, not `border-red-a6 bg-red-a3`.
A class or `var(--…)` naming a step that is not declared is dropped silently, so the
element renders with no tint or border; `renderer/color-steps.test.ts` compiles the
theme and fails on any such name.

**Theming per world:**
- `:root` — the settings light defaults (slate + Radix scales).
- `.dark` on `<html>` — flips the Radix slate scale; accent hover/active *lighten* (the default; they follow the text colour, see 2.4)
  (`color-mix … white`) rather than darken; the elevation ramp switches to
  inset-highlight + soft drop shadow.
- `.kiosk` on `<html>` — always-dark near-black stage. `--su-bg` = `--kiosk-bg`
  (`#0a0a0a`, a neutral near-black chosen over a blue-tinted one); surfaces and text
  become white-opacity steps (`rgba(255,255,255,0.04 … 0.92)`); accent + status tokens
  inherit the brand values.

**Unsaved state is neutral, not amber.** `UnsavedBanner` uses the popover surface
(`bg-popover` + `border-line-strong`) on every surface that has one — the patch sheet,
the layout editor and Integrations. "You have not pressed Save" is *pending*, not
*wrong*; amber earns more as a signal when it is reserved for things that are actually
wrong, and on the kiosk it already means "over/caution".

### 2.4 Themeable brand accent

The brand accent is a **single hex** (`--brand-accent`, default `--blue-9`). The whole
ramp derives from it via `color-mix()`:

```css
--su-accent:        var(--brand-accent);
--su-accent-hover:  color-mix(in srgb, var(--brand-accent), var(--su-accent-shift) 12%);  /* light; 14% in dark */
--su-accent-active: color-mix(in srgb, var(--brand-accent), var(--su-accent-shift) 22%);  /* 26% in dark */
/* --su-accent-shift: black by default (white text darkens), white in .dark / .kiosk; a picked accent sets it */
```

So one picked color works legibly in both themes. It is set per-org in **Branding →
Accent color** (`renderer/settings/sections/branding-section.tsx`): preset swatches
(`ACCENT_PRESETS` — a considered blue plus a few distinct hues), a native custom-hex
picker, and a **Default** button that clears the override. The chosen hex is injected
into `--brand-accent` on the root at runtime; empty falls back to the built-in default.
`applyAccentVar` sets `--su-on-accent` beside it, because no one colour reads on every
accent (white on the dark default is 2.6:1). Hover and press move the accent *away* from that
text: `--su-accent-shift` is the mix target, black when the text is white and white when it is
black, so a state never reads worse than rest.
The accent appears sparingly — primary action, active nav, focus ring, on-toggle.

**Semantic status colors are sacred and separate from brand:** green = live/on-pace,
red = over, amber = caution. They are never themed and, on stage, they *lead* the
hierarchy while the brand accent is near-absent.

### 2.5 Material / elevation

Depth is a **two-step shadow ramp**, retuned per theme, and **Pi-safe — plain box
shadows, no `backdrop-filter`** (which is expensive on Raspberry Pi):

- `--su-shadow-1` — raised card. Light: soft double drop shadow. Dark/kiosk: inset top
  highlight + soft drop shadow (the quiet, material feel).
- `--su-shadow-2` — dialog / popover (deeper).

Two card utilities (in `@layer utilities`) build on the tokens:

- **`.su-card`** — the one refined surface: `--su-surface` fill + `--su-line` hairline +
  `--su-shadow-1`, `rounded-[0.875rem]`. This is the standard card across kiosk and admin.
- **`.su-card-live`** — the **"live owns the screen"** primitive: an on-pace-green edge
  (`--su-live-9`) + soft glow. Swap to red for over-time by setting `--su-live-9` to
  the danger color on the element. Used on the current/live zone in the kiosk.

`.su-card` is now used across `stage-display-view.tsx`, `dashboard-view.tsx`,
`display-picker-view.tsx`, `slot-panel.tsx`, and `status-strip.tsx`.

### 2.6 Spacing, radius, motion

- **Spacing** (4px scale): sections `flex flex-col gap-6`; field internals `gap-1.5`;
  button rows `gap-2`; field padding `px-3 py-2.5`; section wrapper
  `pt-5 max-sm:pt-4 pb-[50vh]` (the `pb-[50vh]` gives scroll runway).
- **Page gutter:** 8px each side (`px-2`), 12px below `sm` (`max-sm:px-3`), applied once
  by the shell's `<main>` and nowhere else — a section never pads its own sides. The
  context strip insets its title by the same amount in CSS, so the page name lines up
  with the content under it. A route that fills the content area edge to edge cancels
  the gutter with the negated pair (`-mx-2 max-sm:-mx-3`). `page-gutter.test.ts` holds
  all three to one number.
- **Full-bleed preview:** a live preview inside a Screens card (`LazyPreview`, which
  gives its `ViewPreview` `bleed`) runs edge to edge — no side inset, side border or
  corner radius — so the card's own border and radius frame it, and its focus ring draws
  over the preview, inside. Its top and bottom rules stay as the seam
  against the card's header and footer. Elsewhere a preview keeps its own `rounded-xl` border.
- **Radius:** `rounded-md` (6px, controls), `rounded-lg` (8px, fieldsets), `rounded-xl`
  (12px, dialogs), `.su-card`'s `0.875rem` (14px), `rounded-full` (pills/dots). Kiosk
  objects use a fractional `cornerRadius` (~`0.0148·H`).
- **Focus (universal):** `focus-visible:ring-2 focus-visible:ring-focus` (the accent).
- **Motion:** `transition-colors` on interactive elements; Radix enter/leave via
  `data-[state]:animate-in/out` (`fade-in-0`/`zoom-in-95`/`slide-in-from-*`); sidebar
  width `transition-[width]`; view-to-view crossfade via `withViewTransition()` where
  supported. State-conveying only, `motion-reduce` respected.

### 2.7 App icon

The mark is a **5×7 dot-matrix S**, the lettering of under-monitor displays and stage
message boards, with a red tally dot off its bottom-right like a decimal point. It is not
a seven-segment S: on a segment display S and 5 are the same glyph.

- **Grid:** on a 1024 tile, dot 76 at a pitch of 96 (a 20 gap). The S alone is centred;
  the tally takes the cell right of the bottom row. Unlit cells are drawn, as on real
  hardware. Upright, flat, no glow or gloss.
- **Color:** the default accent per theme (`#6aa6df` on the dark `#121212` tile, `#2e6691`
  on the light `#f5f5f5` one), tally `--red-9`. Unlit dots are pre-blended solids.
- **Where it appears:** the home screen and install icons (dark only: iOS and Android
  capture one image at install), and the browser tab when no Branding logo is set. The
  tab icon is an SVG that switches to the light tile under a light color scheme; Safari
  keeps the dark default. It is not used inside the app's screens.
- **Files:** every icon in `public/` (`favicon.svg`, `apple-touch-icon.png`,
  `icon-192.png`, `icon-512.png`, `icon-maskable-512.png`) is generated by
  `scripts/build-icons.ts`. Change the geometry there and run `npm run icons`;
  `scripts/app-icons.test.ts` fails if a committed file differs from what it draws.

---

## 3. Components (`renderer/components/ui/`)

Radix-backed where interactive; custom where layout. All via `cn()`. The primitives
now consume **semantic tokens** (`bg-accent`, `bg-fill`, `text-fg`, `border-line-strong`,
`bg-field`, `ring-focus`) rather than raw Radix scales, so a theme or accent change
flows through automatically.

| Component | Key styling (token-based) |
|---|---|
| **Button** | variants `accent` (`bg-accent text-on-accent` → `hover:bg-accent-hover`), `soft` (the accent at low strength: `bg-accent-soft text-accent-soft-fg` with an inset accent line, the text lifted to `--su-accent-text` in dark; for a control that must be findable beside a solid `accent` one without competing with it, such as What's new beside Update now), `filled` (`bg-fill text-fg`), `transparent` (`text-fg-muted hover:bg-fill`); sizes `small` (h-6, `text-caption1`) / `medium` (h-8, `text-footnote`); `rounded-md font-medium`; ring `ring-focus`. Icon-only auto-tooltips from `aria-label`. Icon-only buttons carry the `.touch-target` utility (styles.css), which extends the tap area to 44×44px under `(pointer: coarse)` without changing the drawn size; a mouse sees no difference. Where two or more icon-only buttons sit within ~8px of each other in a row, use `.touch-target-y` instead — it grows the tap area to 44px tall only, staying the host's own width, so neighbouring buttons' enlarged targets cannot overlap and steal each other's taps. |
| **Input** | `h-7 rounded-md border-line-strong bg-field text-footnote text-fg`; focus `border-focus ring-1 ring-focus`; `placeholder:text-gray-a8`. |
| **NumberInput** | input + chevron steppers (`ChevronUp/Down`), hides native spinner, `tabular-nums`, optional `suffix`; commits live on change **and** on each stepper press (`onChange` fires for dirty-tracking, `onCommit` on settle). Holding a stepper repeats it — once immediately, then every 80ms after a 400ms delay — for a mouse and a finger alike. The convention for all numeric fields — never a raw `<input type="number">`. |
| **SearchField** | an `Input` with a `SearchIcon` inside its left edge (`text-fg-subtle`, `pointer-events-none`). `size="md"` is the page search: `h-9`, `size-4` icon, `placeholder:text-gray-a8`. `size="sm"` (default) is for a pane or picker: `h-8`, `size-3.5` icon, `placeholder:text-fg-subtle`. Everything else passes to the input. |
| **Switch** | `h-5 w-9` track; on `bg-accent` (`dark:bg-accent/85`), off `bg-gray-a6`; white `size-4` thumb; ring `ring-focus`. |
| **Select** | trigger like Input (`border-line-strong bg-field`, `ring-focus`); content `bg-surface border-line-strong shadow-md`; item `pl-8` with check; `SelectLabel` = uppercase `text-caption2 tracking-wider text-gray-9`. Skips empty-value items defensively. |
| **Sidebar / SidebarList / SidebarListItem** | `bg-surface border-line` rail. **Grouped nav:** `SidebarGroupLabel` renders a quiet uppercase `text-[10px] tracking-wider text-fg-subtle` heading (degrades to a thin `bg-line` divider in the collapsed icon rail). Active item is **quiet** — `bg-accent/12 text-fg` with an `text-accent` icon (not a saturated fill); inactive `text-fg-muted hover:bg-fill`. Railed items show a right-side tooltip. |
| **Field / FieldSet / FieldGroup / FieldContent / FieldLabel / FieldDescription** | the form-row system: `FieldSet` = `rounded-lg border-line`; `FieldGroup` = `divide-y divide-gray-a4`; `Field` = `px-3 py-2.5 bg-bg`, horizontal stacks below `sm`; `FieldLabel` = `text-footnote font-medium text-fg`; `FieldDescription` = `text-caption2 text-fg-subtle`. |

Other primitives in the folder follow the same token conventions (Dialog, confirm /
AlertDialog, ScrollArea, Separator, EmptyState, ErrorNote, Skeleton, Status, InfoHint,
Collapsible, Toast, UnsavedBanner, ButtonGroup, TooltipProvider, ErrorBoundary).

**A failed read is an `ErrorNote`, never an `EmptyState`.** One danger-toned line
with `role="alert"` — "Couldn't load the saved groups." — in the place the empty
state would have taken, because an empty state drawn for a fetch that failed says
something false about a system that is fine: "no saved groups", "connect Planning
Center". Where the screen carries on without the data, the note says what it is
showing instead ("…so all columns are shown"). `useFailedReads`
(`renderer/lib/use-failed-reads.ts`) keeps which reads failed, logs each on the
component's `/log` tag once per failure streak, and clears it when the read later
succeeds. A display object says it in its own type rather than a banner, since it
is drawn on a wall at whatever size its box is.

**Not connected is a state, not a failure.** Don't make a read Planning Center backs
while `pcoConfigured` is false: the service types would answer 502 and the rest an
empty list, which draws a church with no plans. Say to connect it, in neutral text —
no `ErrorNote`, no log line. When the state itself could not be read, make the reads
anyway, so a real failure still says so, and let a failure from before the state
arrived give way once it says not connected. `pcoConnected`
(`renderer/main/use-stage-state.ts`) is that rule as a function.

---

## 4. The Kiosk / Display world

Every display sits on `.kiosk-surface` (`--kiosk-bg` `#0a0a0a`, flat — no gradient — so
all view kinds match the slots view). Most open with a brand top bar (logo + app name
in `text-caption1 font-title`, optional QR).

`--kiosk-surface-1` (`#171717`) is the one step up, for sticky table chrome (rundown
header/footer bands) and empty-image placeholders. Both are strictly R=G=B: a near-black
with any blue bias reads "blueish" beside the neutral app shell, so ad-hoc darks like
`#14161c` or `#1a1a2e` must not come back — reach for the token.

**Paint the kiosk ground only with the class.** An element that sets
`background: var(--kiosk-bg)` and does *not* carry `.kiosk-surface` gets the near-black
ground and the **app's** foregrounds: `--color-fg: var(--su-fg)` is declared on `:root`,
so it resolves there and inherits down, and redefining `--su-fg` lower in the tree
changes nothing. In light mode that is `#161b22` on `#0a0a0a` — 1.14:1, invisible. The
class re-declares the `--color-*` family directly, which is the only way a nested
preview gets stage foregrounds. This is why the layout editor's canvas, `LayoutRenderer`
and `EmbeddedView` all carry it.

Inside it, foregrounds come from the semantic tokens (`text-fg`, `text-fg-muted`,
`text-fg-subtle`, `text-fg-faint`, and the rundown's `text-fg-strong` and
`text-fg-soft`) — **never** a Radix palette step. `.kiosk-surface` re-declares those
six, the ground, surface and line colours, one fill and the warning colour. A
second rule, `:root:not(.dark) .kiosk-surface`, applies only in the light app and
sets the two accent colours (`--color-accent`, lifted 22%, and `--color-accent-text`,
lifted 45% from the operator's pick or, unset, the dark default `#6aa6df`, as the
real kiosk draws it). Nothing else is re-declared, so `text-gray-7` on a kiosk
ground still follows the app theme: `#484848` in dark, 2.16:1. Status colours (`--red-*`,
`--green-*`, `--amber-*`) are the exception and stay — a state that means something has
to keep its hue on both grounds.

Glass bars use `backdrop-filter: blur(20px)` **without** `saturate()`: over a coloured
stage background the saturation boost amplifies exactly the hue cast the neutral rule
exists to prevent.

**Department accents** (`rundown-table.tsx` `departmentColor`) are drawn from the same
palette the patch sheet offers, spread amber / green / blue / teal / red with a neutral
grey fallback — no purple or magenta. They must stay 6-digit hex: callers append an
alpha suffix (`` `${color}1f` ``).

**Hero readouts** (`stage-display-view.tsx`, `dashboard-view.tsx`): clock / countdown /
SPL / RF render in **IBM Plex Mono** at fluid `clamp()`+`vmin` scale with
`tabular-nums`. The current/live item uses the **live-owns-the-screen** treatment —
on-pace `text-live-11`, flipping to `text-red-10` when over. Panels are `.su-card`.

**Custom-layout style system** — the most formalized part of the kiosk. A `LayoutStyle`
(`main/types/stage.ts`) whose sizing fields are **fractions of canvas height**, applied
by `boxStyle()`/`textStyle()` in `layout-renderer.tsx` (`fontSize`, `fontWeight`,
`color`, `background`, `cornerRadius`, `borderColor/Width`, `textShadow`, `boxShadow`,
`lineClamp`, …). `CARD_PRESETS` / `SURFACE_PRESETS` (`layout-editor.tsx`) provide
one-click card accents (neutral / green / red / amber / flat) and elevation dimensions;
saved layouts continue to work.

**Brand logo** (`brand-logo.tsx`): monochrome (CSS mask filled with `currentColor`,
adapts to surrounding text color) or full-color `<img>`.

---

## 5. The Settings / Admin world

**Shell** (`renderer/app/shell.tsx` + `SplitView` / `Sidebar`): a two-pane split — a sidebar
(`bg-surface border-r border-line`, expanded / collapsed icon rail, persisted) over a
scrolling content pane; on mobile a top bar + hamburger drawer. The nav is **grouped**
via `SidebarGroupLabel` (Content / Output / Identity / System) with quiet uppercase
labels and a **quiet active state** (accent-tint fill, accent icon — no saturated
block). Sections: Plan, Views, ServiceCue, Displays, Integrations, Connect, Branding,
History, Baptisms, Advanced.

**Theme.** `.dark` on `<html>`, key `stage-utility-theme`, no-flash inline script in
`settings-window.html` (falls back to `prefers-color-scheme`). Radix slate does the rest.

**Section layout convention** (every section in `renderer/settings/sections/`):

```tsx
<div className="flex flex-col gap-6 pt-5 max-sm:pt-4 pb-[50vh]">
  <FieldSet title="…">
    <FieldGroup>
      <Field orientation="horizontal">
        <FieldContent>
          <FieldLabel>…</FieldLabel>
          <FieldDescription>…</FieldDescription>
        </FieldContent>
        <Input | Switch | Select | NumberInput … />
      </Field>
    </FieldGroup>
  </FieldSet>
</div>
```

**Iconography:** Lucide only, **no emojis** (hard rule). Default `text-gray-*`, semantic
tokens for status (`text-ok-11` / `text-danger-11` / `text-warn-11`, or Radix
`red-10` for destructive icons). Commit-on-blur for persisted text fields; dnd-kit for
reorderable lists; toast + `confirm()` for feedback.

---

## 6. Public-repo neutrality

The app **ships brand-neutral** — the tool's own blue-family accent default, a generic
mark, and the name "Stage Utility." No org identity is hardcoded (never a church or organisation name).
An org applies its real identity entirely through **Branding**: the **accent** (one hex
→ full ramp) and the **logo** (with a monochrome recolor option). This keeps the public
repo generic while letting any deployment look like itself.

---

## 7. File map

| Area | File |
|---|---|
| Tokens, fonts, type scale, `.su-card` material, `.glass-*` legacy | `renderer/styles.css` |
| Theme boot (no-flash) | `index.html` (`.kiosk`), `settings-window.html` (`.dark`) |
| UI primitives | `renderer/components/ui/*` |
| Accent picker | `renderer/settings/sections/branding-section.tsx` |
| Kiosk views | `renderer/main/*` (`stage-display-view.tsx`, `dashboard-view.tsx`, …) |
| Custom-layout renderer + style system | `renderer/main/layout-renderer.tsx`, `main/types/stage.ts` (`LayoutStyle`) |
| Card/surface presets | `renderer/main/layout-objects.ts` (`CARD_PRESETS`); the editor is `renderer/editor/layout-editor.tsx` |
| App shell + pages | `renderer/app/shell.tsx`, `renderer/app/*`, `renderer/settings/sections/*` |
| Slot/panel kiosk components | `renderer/components/slots-columns.tsx`, `slot-panel.tsx`, `status-strip.tsx`, `brand-logo.tsx` |
| Class helper | `renderer/lib/cn.ts` |

---

## 8. Known follow-ups

- **Phase 4 — custom-layout editor polish.** The dense `layout-editor.tsx` still needs
  the material-ramp + accent + field-grouping treatment (group the ~17 flat style
  fields; surface presets on the new ramp; Layers-panel tidy). No behavior change planned.
- **`.glass-*` holdouts.** The legacy `.glass-card` / `.glass-dark` / `.glass-sheen`
  utilities remain defined in `renderer/styles.css` but are effectively unused now that
  the kiosk cards migrated to `.su-card` (`slot-panel.tsx` even documents deliberately
  skipping `.glass-card`). They're pending removal once confirmed dead. (The
  `glass-green/red/amber` entries in `layout-editor.tsx` are preset *labels*, not the CSS
  utility.)
