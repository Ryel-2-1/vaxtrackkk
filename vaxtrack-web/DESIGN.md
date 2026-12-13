---
name: VaxTrack
description: Quiet Console — a calm, box-free operations UI for vaccine delivery logistics
colors:
  green-950: "#0b211a"
  green-900: "#123126"
  green-800: "#135438"
  green-700: "#16683f"
  green-600: "#1f7d4d"
  green-100: "#dcefe4"
  green-50: "#eff7f2"
  gray-900: "#1d1d1f"
  gray-800: "#2c2c2e"
  gray-700: "#3a3a3c"
  gray-600: "#55555a"
  gray-500: "#6e6e73"
  gray-400: "#a1a1a6"
  gray-300: "#d2d2d7"
  gray-200: "#e5e5ea"
  gray-100: "#f0f0f3"
  gray-50: "#f6f6f8"
  canvas: "#ffffff"
  surface: "#ffffff"
  sidebar-bg: "#fbfbfc"
  separator: "rgba(60, 60, 67, 0.13)"
  separator-strong: "rgba(60, 60, 67, 0.22)"
  success-text: "#147a3a"
  success-bg: "#e8f5ed"
  success-border: "#c3e2cf"
  success-dot: "#28a35a"
  warning-text: "#a8510a"
  warning-bg: "#fdf6e8"
  warning-border: "#f0dcb2"
  warning-dot: "#f0a020"
  danger-text: "#b42318"
  danger-bg: "#fdf1f0"
  danger-border: "#f4cbc6"
  danger-dot: "#e5484d"
  info-text: "#0f766e"
  info-bg: "#e9f5f3"
  info-border: "#bcdeda"
  info-dot: "#14a090"
typography:
  display:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, SF Pro Display, Segoe UI Variable Display, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "clamp(30px, 3.2vw, 40px)"
    fontWeight: 700
    lineHeight: 1.05
    letterSpacing: "-0.024em"
  headline:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, SF Pro Display, Segoe UI Variable Display, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "clamp(21px, 2.1vw, 26px)"
    fontWeight: 700
    lineHeight: 1.15
    letterSpacing: "-0.024em"
  title:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, SF Pro Display, Segoe UI Variable Display, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "19px"
    fontWeight: 600
    lineHeight: 1.25
    letterSpacing: "-0.012em"
  body:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, SF Pro Text, Segoe UI Variable Text, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.5
    letterSpacing: "normal"
  caption:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, SF Pro Text, Segoe UI Variable Text, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "13px"
    fontWeight: 500
    lineHeight: 1.3
    letterSpacing: "normal"
  label:
    fontFamily: "system-ui, -apple-system, BlinkMacSystemFont, SF Pro Text, Segoe UI Variable Text, Segoe UI, Roboto, Helvetica Neue, Arial, sans-serif"
    fontSize: "12px"
    fontWeight: 600
    lineHeight: 1.2
    letterSpacing: "normal"
rounded:
  control: "8px"
  card: "12px"
  pill: "999px"
components:
  button-primary:
    backgroundColor: "{colors.green-700}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    padding: "0 14px"
    height: "34px"
  button-primary-hover:
    backgroundColor: "{colors.green-800}"
    textColor: "#ffffff"
    rounded: "{rounded.control}"
    height: "34px"
  button-secondary:
    backgroundColor: "{colors.gray-100}"
    textColor: "{colors.gray-900}"
    rounded: "{rounded.control}"
    padding: "0 14px"
    height: "34px"
  button-secondary-hover:
    backgroundColor: "{colors.gray-200}"
    textColor: "{colors.gray-900}"
    rounded: "{rounded.control}"
    height: "34px"
  icon-button:
    backgroundColor: "transparent"
    textColor: "{colors.gray-600}"
    rounded: "{rounded.pill}"
    height: "36px"
  input-field:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.gray-900}"
    rounded: "{rounded.control}"
    padding: "0 12px"
    height: "40px"
  nav-item:
    backgroundColor: "transparent"
    textColor: "{colors.gray-600}"
    rounded: "{rounded.control}"
    padding: "0 10px"
    height: "34px"
  nav-item-hover:
    backgroundColor: "{colors.gray-100}"
    textColor: "{colors.gray-900}"
    rounded: "{rounded.control}"
    height: "34px"
  nav-item-active:
    backgroundColor: "{colors.green-50}"
    textColor: "{colors.green-700}"
    rounded: "{rounded.control}"
    height: "34px"
  status:
    backgroundColor: "transparent"
    textColor: "{colors.gray-600}"
    padding: "0"
  kpi-tile:
    backgroundColor: "{colors.gray-50}"
    textColor: "{colors.gray-900}"
    rounded: "{rounded.card}"
    padding: "16px 18px"
  menu:
    backgroundColor: "rgba(255, 255, 255, 0.92)"
    textColor: "{colors.gray-900}"
    rounded: "{rounded.card}"
    padding: "6px"
---

# Design System: VaxTrack

## Overview

**Creative North Star: "Quiet Console"** *(internal design metaphor, not a customer-facing product name)*

VaxTrack is a working tool for people moving temperature-sensitive vaccines on a deadline: Admins watching stock and money, Dispatchers assigning riders, Med Reps placing and following orders. The interface should get out of their way. It borrows the manner of Apple's own apps: a white field, a light sidebar, system type, hairline separators, and almost nothing drawn around content. Structure comes from space, type size and alignment, not from boxes. Colour is a signal, and only a signal.

Adopted 2026-12-13 on branch `ui/quiet-console`. It replaces the earlier "Cold-Chain Console" (deep-pine sidebar, Inter, white cards on a grey field). Treat that look as superseded wherever it survives.

**Key characteristics:**
- White canvas and a near-white sidebar; no page-level grey field.
- Sections are not boxes. A section is a heading, a hairline and its content.
- The only filled shapes at rest are recessed tiles (summary figures, small grouped items) in `gray-50`.
- Status is a coloured dot and a word, never a filled pill.
- System fonts (SF Pro on Apple, Segoe UI Variable on Windows); no web font.
- Tabular figures on every count, amount, time and ID.
- Motion is short, eased out, and explains a change; nothing moves on its own except a live "in transit" dot.

## Colors

Neutral greys carry the whole interface. One green is the accent. Four semantic colours mark state.

### Accent
- **Pine Accent** (`green-700 #16683f`, 6.6:1 on white): primary buttons, the active nav item's text and icon, links, focus ring, selection. Hover and pressed `green-800 #135438`. `green-50 #eff7f2` is the active nav fill and selected-row tint. `green-950`/`green-900` survive only in legacy dark surfaces.

### Neutral (Apple-style greys)
- **Ink** `gray-900 #1d1d1f`: primary text and figures.
- **Ink 2** `gray-600 #55555a`: secondary text, nav items.
- **Ink 3** `gray-500 #6e6e73`: captions, table headings.
- **Icons/disabled** `gray-400 #a1a1a6`. **Field borders** `gray-300 #d2d2d7`.
- **Fills** `gray-100 #f0f0f3` (hover, secondary buttons) and `gray-50 #f6f6f8` (recessed tiles).
- **Separator** `rgba(60,60,67,0.13)`: every hairline. Translucent so it reads the same on white and on tiles.
- **Canvas / surface** `#ffffff`; **sidebar** `#fbfbfc`.

### Semantic state
Each state has a text colour, a quiet background (alerts and banners only), a border and a **dot**:

| State | Text | Dot | Means |
|---|---|---|---|
| Success | `#147a3a` | `#28a35a` | delivered, issued, approved, healthy |
| Warning | `#a8510a` | `#f0a020` | loading, waiting on stock, ready to act, expiring |
| Danger | `#b42318` | `#e5484d` | delayed, failed, errors |
| Info | `#0f766e` | `#14a090` | assigned, in transit, live monitoring |

### Named Rules
**The State-Only Color Rule.** Colour marks state; chrome and data stay neutral. On a healthy screen, the coloured pixels are dots, the accent button and little else.

**The Fixed Meaning Rule.** Green = normal/done, amber = waiting or needs action, red = something went wrong, teal = moving or live. Never swap them for looks, and never use raw hex that bypasses the tokens.

## Typography

**UI font:** the system stack (`--font-ui`: system-ui, SF Pro Text, Segoe UI Variable Text…). **Display:** the same family's display cut (`--font-display`). **Mono:** `ui-monospace`, SF Mono, Cascadia Mono, for codes only. No web font is loaded.

### Hierarchy
- **Display** (700, clamp(30–40px), −0.024em): summary figures only, tabular, counted up on load.
- **Headline** (700, clamp(21–26px), −0.024em): the page title, owned by the top bar. Exactly one `<h1>` per page.
- **Title** (600, 19px): section headings inside a page.
- **Body** (400, 14px/1.5): table cells and content.
- **Caption** (500, 13px): status words, figure labels, secondary lines under a cell.
- **Label** (600, 12px): table headings and small field labels, in `ink-3`.

### Named Rules
**The Sentence Case Rule.** Everything is sentence case: nav groups, headings, table headings, buttons, statuses. No uppercase labels, no letter-spaced eyebrows.

**The Tabular Rule.** Counts, money, dates, times and order IDs use tabular figures so columns line up.

## Layout

**Shell.** One persistent shell per role. A near-white sidebar on the left (230–240px: the role shells still differ slightly; unify when touching them), and a translucent white top bar (72px, background blur, hairline bottom) over a white content column.

**Sidebar.** Brand row (logo + "VaxTrack"), the role as a grey subtitle, sentence-case grey group labels, 34px nav items, then Logout and the profile pinned to the bottom with a hairline above the profile. Under 900px it becomes an off-canvas drawer.

**Top bar.** Left: the page title and its ⓘ "About this page" hint. Right: the page's own actions, then the bell. Pages put their hint and actions there through `TopbarSlot` (`components/ui/TopbarSlot.jsx`); below 900px the actions render at the top of the content instead, while the hint stays beside the title.

**Page actions.** At most one primary button. Secondary actions go under a **More** menu (`ActionMenu`). A page never repeats its title as an in-page heading.

**Sections.** Separated by generous space (40–56px), each with a title and a hairline. Grids collapse to one column below 1000px; summary tiles go 2×2 below 720px.

## Elevation & Depth

Flat. Nothing at rest has a shadow (`--shadow-card: none`).

- **Float** (`--shadow-float`: `0 24px 48px -12px rgba(0,0,0,.22)` + a 0.5px outline): temporary layers only — dialogs, menus, drawers, popovers.
- **Translucency** (white at ~85–92% + backdrop blur): the top bar and menus, so content passing under them stays faintly visible.

### Named Rules
**The No-Box Rule.** Do not draw a border, fill or shadow around a page section. Use a heading, a hairline and space. If grouping is truly needed for small items (figures, filter tiles), use a recessed `gray-50` tile with no outline.

**The No Side-Stripe Rule.** No coloured left rails on rows, cards or nav items. Selection is a tint (`green-50`); urgency is the status dot and word.

## Shapes

- `8px` (`--radius-control`): buttons, inputs, nav items, icon tiles.
- `12px` (`--radius-card`): recessed tiles, dialogs, menus, banners.
- `999px` (`--radius-pill`): icon buttons, avatars, the count badge, the Dispatcher live-status label.

## Motion

Tokens: `--ease-out` `cubic-bezier(0.16,1,0.3,1)`, `--ease-move` `cubic-bezier(0.32,0.72,0,1)`; `--dur-fast` 140ms, `--dur-base` 220ms, `--dur-slow` 360ms. All durations become 0 under `prefers-reduced-motion`.

- **Route change:** content fades in (`qcPageIn`, opacity only — a rise read as shaking).
- **Dialogs:** rise into place like a sheet (`qcSheetIn`: opacity, scale .97, translate 10px), using the individual `scale`/`translate` properties so `floatingWindow.js`'s inline `transform` still works.
- **Menus:** `qcMenuIn`, a short fade and drop.
- **Figures:** count up on load (`CountUp`, ease-out-expo); bars grow in.
- **Live:** only "in transit" dots and the Dispatcher's live GPS dot pulse, as a slow ring. Nothing else loops.

## Components

### Buttons (`.qc-btn`)
- **Primary** (`qc-btn-primary`): `green-700` fill, white text, 34px tall, 8px radius, 14px/500. Hover `green-800`.
- **Secondary** (`qc-btn-secondary`): `gray-100` fill, ink text, no border. Hover `gray-200`.
- **Icon button:** 36px circle, transparent, `ink-2` icon; hover `gray-100`.
- Disabled is 50% opacity. Older page buttons keep their own classes until their page is reworked.

### More menu (`ActionMenu`)
A secondary "More" trigger opening a translucent, blurred list with the float shadow. Full keyboard support (arrows, Home/End, Escape, Tab closes); choosing an item returns focus to the trigger so dialogs restore focus correctly.

### Status
A 7px coloured dot and the word in `ink-2`, 13px/500 (`.m-badge`, `.ohx-stage`, `.inv-status-badge`, audit outcomes). Delayed/failed use red bold words; in transit uses a teal word with a pulsing dot; cancelled is a hollow grey dot; unknown is a hollow square in italics.

### Summary figures (`KpiCard`)
A recessed `gray-50` tile, no border, 12px radius; label 13px `ink-2`, figure 30px display. Attention figures colour the number, not the tile.

### Tables
One style for every role on screens over 768px: transparent 12px/600 `ink-3` sentence-case headings over a hairline; 14px cells with 12px vertical padding and a hairline between rows; no row hairline under the last row; hover fills `gray-50`; tabular figures. Phones keep each table's card layout. Invoice documents keep the client's printed template. A relative time ("2d ago") shows the exact Manila date and time on hover.

### Inputs
White, `gray-300` border, 8px radius; focus is a 3px translucent green ring (`--focus-ring`). Search fields use a `gray-100` fill with no border.

### Navigation
34px items, `ink-2`, 14px. Hover `gray-100`. Active: `green-50` fill with `green-700` text and icon, `aria-current="page"`, no rail.

### Bell
An icon-only button with a red count badge (white 2px ring). The accessible name and hover title carry the words ("Go to Alerts…").

## Do's and Don'ts

### Do:
- **Do** let space, type and hairlines carry structure.
- **Do** put the page's hint and actions in the top bar through `TopbarSlot`, with one primary action and the rest under More.
- **Do** show status as dot + word through the shared classes.
- **Do** use the tokens in `src/styles/tokens.css`; never raw hex for state.
- **Do** keep motion short, eased out, and off under reduced motion.
- **Do** portal Admin dialogs through `AdminDialogLayer`.

### Don't:
- **Don't** wrap sections in cards, or nest boxes in boxes.
- **Don't** use filled status pills, uppercase labels, coloured side stripes, gradients or decorative shadows.
- **Don't** load a web font or set a second typeface for headings.
- **Don't** repeat the page title inside the page, or show page descriptions as visible paragraphs (they go behind ⓘ).
- **Don't** introduce blue; "info" is teal.

### Known gaps — do not canonize
- **Sticky table headings** are not in place: each table scrolls sideways in its own wrapper, which stops headings sticking to the page.
- **Right-aligned numbers:** the rule exists (`.num`, `.is-num`, `[data-num]`) but most tables don't mark their number columns yet.
- **Legacy layers.** `quiet-console.css` loads last and wins over older role layers with `html #root` + `!important`. That is transitional; as pages are reworked, their old CSS should be removed, not fought.
- **Sidebar width** differs slightly between role shells.
- **Dark mode:** tokens are ready to take a `:root[data-theme="dark"]` block, but there is no dark theme yet.
