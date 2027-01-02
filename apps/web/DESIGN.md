# Datum web design rules

The rules, values and patterns every screen in `apps/web` follows. Read this
before you design or build a screen; check a finished screen against the
checklist at the end.

The product is **Datum**; **OCMGR** is the company that makes it. In-app copy
says Datum for the thing a person is using and OCMGR only where the company
acts (billing, support, legal). Identifiers keep their names (`OCMGR_*`,
`@ocmgr/*`, `ocmgr_live_…`).

Where the values live:

- **Colour, type, radius, shadow and measure tokens**: `src/theme.css` (`@theme` and its
  dark-mode block). This file explains them. If the two disagree, `theme.css`
  is right and this file is out of date.
- **Chart values** (series colours, fonts, radii in Vega and the server's SVG
  renderer): `packages/chart-theme`. In-app charts, generated report charts and
  the MCP's charts all read from there, so a chart change goes there first.
- **The colour rule** (one pink, and what it may mean): the comment at the top
  of `src/theme.css`. Rule 7 below summarises it.

The Paper source is the OCMGR file, page "App — Visual hierarchy pass
(Nov 2026)": before, after, rationale and dark boards for Member profile,
Members, Home and Activity, with the Mobbin references behind each change.
The brand side (wordmarks, the site palette, brand type, the shared left menu
and sign-in controls) is "Design kit — OCMGR & Datum (Nov 2026)", Kit 03, and
the sign-in boards are "Datum — Sign in · scenes direction (Nov 2026)".

## The problem these rules solve

Without them, almost everything renders as 13–14px regular text separated by
hairlines: labels look like values, one section looks like the next, and a
screen with a lot of data is hard to scan. Each rule below gives one clear
answer to "what should I read first?".

## The rules

### 1. Chrome on grey, content on a sheet

The sidebar and the margin around the page sit on `--color-chrome`. The screen
itself is one raised sheet (`bg-ground`, `rounded-sheet`, `--shadow-raised`),
8px in from the window edges on desktop. Navigation and data no longer compete
for the same ground. On mobile the sheet fills the width with no margin.

The active nav row is a raised white pill (`raised bg-raised`), with a pink
icon and ink label. It no longer uses a pink wash.

*From Linear and Amplitude.*

### 2. A real type scale

| Role | Token | Size / line | Weight | Colour |
|---|---|---|---|---|
| List page title (`PageHeader` without `parent`) | `text-head` | 22 / 28, −0.015em | 600 | ink |
| Detail page hero name | `text-hero` | 24 / 30, −0.015em | 600 | ink |
| Detail breadcrumb (`PageHeader` with `parent`) | `text-base` | 13 / 16 | 400 parent, 500 current | muted / ink |
| Section heading inside a page | `text-section` | 16 / 22 | 600 | ink |
| Card heading, group head | `text-base` | 13 / 16 | 600 | ink |
| Key fact or KPI value | `text-fact` / `text-figure` | 20 / 26, 28 / 34 | 600 | ink |
| Row anchor (a name, a title) | `text-row` | 14 / 18 | 500 | ink |
| Row figure (the number a list is sorted by) | `text-row tabular-nums` | 14 / 18 | 600 | ink |
| Body, values in a property list | `text-base` | 13 / 16 | 400 | ink |
| Labels, meta, counts beside headings, other figures | `text-fine` or `text-cell tabular-nums` | 12 / 16, 13 / 18 | 400 | muted |
| Identifiers, log times, chart axes | `font-mono text-fine` / `text-cap` | 12 / 16, 11 / 16 | 400 | muted |

A settings tab has a 16px title (`SettingsHeading`). Each section inside
it has a 13px semibold title (`SettingsSection`) with an optional 12px
muted sentence under it. Nothing on a settings tab is larger than the page
title.

There are **no mono capitals** anywhere: not as headings, not as overlines
above a block ("LIVE PREVIEW", "NEEDS JUDGEMENT"), not as column heads. A
label above a block is `text-fine text-muted` in sentence case; a heading is
one of the rows above. JetBrains Mono is for things a person copies or lines
up by character: ids, keys, event topics, clock times in a log, chart axes.
Counts in a table are the sans face with `tabular-nums`, so "4,718" in Members
and "412" in Segments are the same numerals. `.tabular-nums` never wraps.

### 3. Labels step back, values step up

- A label sits in a **fixed lane** (`w-[88px]` in the profile card), muted,
  sentence case (`first-letter:uppercase` where the source is a field name).
- A value is ink, one size up from its label.
- An empty value only a source can fill shows "—". A value a person can
  fill says "Add…" in `--color-muted`.
- No dotted underlines on ordinary values. A `Tooltip` around a value uses
  `mark="none"`. Keep the dotted mark for terms people need explained, such as
  a column header or a metric name.

*From Twenty and Stripe.*

### 4. Group with space and cards, not rules

- Facts that belong together share a **card**: `rounded-sheet bg-raised`,
  `--shadow-raised`, padding 16px × 14px, with a 13px semibold heading, a
  muted count and at most one action on the right. `railSection` and
  `railHeading` in `src/screens/member/parts.tsx` are the shared classes.
- A column of cards sits on `--color-rail` with 12px between cards.
- Sections on a page are separated by 24–28px of space, not by a rule.
- Hairlines (`border-rule`) are for the rows of a table or list only. Nothing
  draws a line *inside* a card: a card's secondary detail (a connection's base
  URL and tokens) sits on one `bg-panel` band under its header, like a table
  footer, with space between its rows.
- A long list is broken into **group heads** with a count: `bg-panel`, 13px
  semibold ink label, then `· N` in muted 12px (Activity's day and wait
  groups, the profile's months).

*From Linear and Plain.*

### 5. Two anchors per row

Every repeated row has exactly two things to read first: the **name** on the
left (14px medium ink) and the **number that the list is sorted by** on the
right (14px semibold ink, `tabular-nums`). Everything between them steps down:

- Sources are an icon plus a muted label, with no border.
- Tags are a soft fill (`bg-wash`) with no border. Segments are muted text.
  Show two and then `+N` (rule 9).
- Sparklines use `tone="quiet"` (rule 8).
- Row actions (Route…, Mark handled) appear on **hover or focus**
  (`opacity-0 group-hover:opacity-100 focus-within:opacity-100`), and stay
  visible on touch devices (`[@media(hover:none)]:opacity-100`). Bulk actions
  live in the header or the bulk bar.
- Columns are fixed lanes (`colgroup` widths or fixed-width cells), so they
  line up across rows.

*From Attio and Linear.*

### 6. Summaries scale, rows don't

Every long surface leads with a summary and ends with one, so it still gives
an answer at 18,402 rows:

- A detail page has a **key facts strip** under the name with four facts, up to five,
  in one bordered `rounded-sheet` row, label above value
  (`src/screens/member/key-facts.tsx`).
- A list page has **view tabs with counts**, then a **footer** that says how
  much is loaded (`N of M loaded`) on a `bg-panel` band.
- Home leads with **action cards**: a 32px number, a plain noun, one line of
  context and one pink link. Caught-up items shrink to a green-tick line under
  them.

*From Amplitude and Attio.*

### 7. One pink

`--color-accent` (#FF2D8A) means only selection, focus, links, the primary
action and "new or live". Everything else is ink, muted, faint, rule, wash and
panel. `--color-healthy` means "running or up", `--color-danger` means "a
negative number or something needing attention". Type in pink uses
`--color-accent-text`. Type *on* pink is always ink (`--color-on-accent`),
never white. `test/colour-rule.test.ts` enforces this.

Keep **one primary button per screen**. Secondary actions use the default
`Control`.

**Buttons.** Hover changes a button's colour, background or shadow, never its
weight or size: bold words are wider, so they would move what is beside them.
Bold marks what is selected. `test/hover-size.test.ts` looks for hover rules that
set weight or size in the stylesheets and Tailwind classes.

**Add buttons.** Where an "add" sits decides how it looks, never which
section happened to be free of another primary:

| Where | Looks like | Examples |
|---|---|---|
| The one create on a list page, in its page header | `Control variant="accent"` (pink) | New tag, Create link, New segment |
| Adding to a section of a settings page, right of the section heading | default `Control` (outline), "Add *noun*", no "+" | Add domain, Add provider, Add client |
| Adding inline, inside a list, card or form, where the new item appears | `text-accent-text` text button, "+ Add *noun*" | + Add condition, + Add note |

- A settings page is a stack of equal sections, so none of its adds is the
  primary: all of them are outline. A sheet's or dialog's submit is its
  primary and is pink.
- A section's add is always in its heading, also when the list is empty, so it
  never moves between the heading and the empty state. The empty state is one
  bordered card with one muted line and no button.
- The "+" belongs only to the inline text button. A bordered or pink button
  never carries one: the word "Add" already says it.
- A singleton (the SSO provider, the SCIM connection) has no list to add to.
  Its setup action ("Set up SSO", "Connect SCIM") sits inside its card.

**Row and card actions.** One action is the action itself: a ghost text
button in the row's trailing lane, or an outline button on a card ("Rotate
token", "Disconnect"). Two or more go behind a 32px `⋯` icon button with no
chevron. Count the actions a row has in its current state, and put actions
about a status ("View record", "Check now") beside the status rather than in
the trailing lane. An action the server would refuse (removing the domain SSO
uses) is shown disabled with the reason in its tooltip, not left to fail.

### 9. One line, then cut

A value takes one line. When it does not fit it is cut with an ellipsis
(`truncate`, on a `min-w-0` parent) and the whole value goes in `title`; it
never wraps onto a second line and pushes its neighbours down. This holds for
a card title on Home, a tag in a cell and a figure in a lane. The exceptions
are a hero's meta, and a `Td wrap` of chips and counts, where a cut would hide a
fact with no other place to read it.

- **A row is at most two lines**: the anchor, and one muted line of meta under
  it. The meta line is a single `h-[18px]` no-wrap line, so a row with three
  facts and a row with seven are the same height. Activity's row is the
  reference (`screens/Activity.tsx`, `Row`).
- **A list of chips shows two, then `+N`** (three in a detail hero). `More` in
  `ui/primitives.tsx` is the one way to write it: muted, with every hidden
  name in its tooltip, and a button when the list can open in place. Tags in a
  cell, a segment's "Used by", an organization's sources and a member's
  pending matches all use it. A list never wraps to make a row taller.
- **A summary says how many, not which.** Home's "Sources need attention" is a
  count and the two commonest reasons, not twenty source names; the list is
  one click away.
- **A native `select` and an input carry a width** (`w-[160px] max-w-full`).
  A select is as wide as its longest option, and without a width a long tag
  name pushes it out of its row and over the pane beside it.

### 10. Say it once, briefly

The screen is the explanation. Before adding a sentence, check whether a
label, a number or a tooltip already says it.

- A section gets a heading and **at most one muted sentence**. A paragraph
  that explains how a feature works belongs in the docs, behind the heading's
  `Tooltip` `docsHref`.
- Numbers go in a **fact strip** or a table, not in prose ("Thread tone: 7
  calls in 2026-09, 500 included" is two facts and a note).
- Repeated things go in a **table**, one line per thing, never a stack of
  sentences (agent subscriptions, API keys, deliveries).
- A state is a word and a dot ("Active", "3 failed"), not a sentence.
- Buttons are a verb and a noun, two words where possible. No button carries a
  keyboard letter (`Yes, merge M`), and no footer lists keys (`J K · X
  select`). Shortcuts still work; they are listed in the shortcuts dialog
  (`?`), set as `aria-keyshortcuts`, and may appear in a `title`.
- Placeholders are a noun phrase with no trailing ellipsis ("Search members").
- Don't show an identifier (a connector kind, a client id) under a name that
  already says the same thing.

## Charts (rule 8)

- **Past periods are a tint, the current period is the full colour**: history
  bars are `--color-accent-tint`, this period's bar is `--color-accent`. "Now"
  is the only loud bar. `Histogram` and `Sparkline` do this by default
  (`tone="accent"`).
- In a column of many sparklines (the Members list), use `tone="quiet"`:
  history `--color-faint`, current `--color-muted`. Twelve rows of pink would
  be twelve loud things.
- A zero week is a 2px `--color-rule` stub. An unknown week (before the data
  starts) is `--color-wash`.
- Axis labels are `font-mono text-cap text-muted`, uppercase dates.
- Vega charts take their colours from `packages/chart-theme`. Do not hard-code
  a hex in a chart spec.

## Measures

One set of heights, so a row on Members and a row on Sources are the same row.
They are spacing tokens in `src/theme.css`, used as `h-row`, `min-h-toolbar`
and so on. Do not write `h-[61px]` or `min-h-14`; if a new measure is needed,
add a token here first.

| Token | Value | Use |
|---|---|---|
| `row` | 56px | A list or table row with an avatar or two lines (Members, Organizations, Segments, Tags, Sources, Activity, routing rules, settings tables) |
| `row-compact` | 44px | A one-line row inside a detail page or a log (key people, recent activity, presence, delivery attempts) |
| `thead` | 36px | A table's header row and a group head |
| `toolbar` | 52px | The filter row under a page header: 32px controls with 10px above and below (`min-h-toolbar px-6 py-2.5`) |
| `footer` | 44px | The "N of M loaded" band at the foot of a list |
| `control` | 32px | Every button, single-line input, select, search box and segmented control |

Spacing between things:

- Page gutter 24px (`px-6`). Cells in a row have `pr-4`; the last cell `pr-6`.
- Between controls in a toolbar 8px (`gap-2`).
- Between a label and its control 6px; between fields in a form 16px
  (`gap-4`). Use 24–28px between groups of fields (`gap-6`, `gap-7`) and
  28px between settings sections (`gap-7`).
- Inside a card 16px × 14px; between cards 12px.
- An avatar and its name 10px (`gap-2.5`); a name and its second line 2px.

## Surfaces and colours

| Token | Light | Dark | Use |
|---|---|---|---|
| `--color-chrome` | #F4F4F4 | #0A0A0A | Window ground, sidebar |
| `--color-ground` | #FFFFFF | #141414 | The sheet, inputs, table headers, sticky headers |
| `--color-rail` | #FAFAFA | #111111 | Ground under a column of cards |
| `--color-panel` | #FAFAFA | #191919 | Group head, footer band, trend panel |
| `--color-raised` | #FFFFFF | #1C1C1C | Cards, the active nav row, sidebar search |
| `--color-wash` | #F2F2F2 | #222222 | Hover, tag fill, selected chip |
| `--color-rule` | #E5E5E5 | #2A2A2A | Hairlines |
| `--color-ink` | #111111 | #EDEDED | Text that answers the question |
| `--color-muted` | #6B6B6B | #9A9A9A | Labels, meta, “Add…” |
| `--color-faint` | #CCCCCC | #565656 | Quiet history bars and other decoration |
| `--color-accent` | #FF2D8A | #FF2D8A | Rule 7 |
| `--color-accent-text` | #C91C68 | #FF2D8A | Pink type |
| `--color-accent-tint` | #F6C6DA | #5A1F3A | Chart history (rule 8) |
| `--color-accent-wash` | #FFF0F6 | #351322 | A callout that pink owns (a pending match) |

**Elevation is lightness in dark mode.** Each layer that comes forward is a
step lighter: chrome #0A0A0A → sheet #141414 → card #1C1C1C. Shadows don't
show on dark grounds, so `--shadow-raised` becomes a 1px white ring at 8%
opacity. Never use a dark value lighter than the layer above it.

Shapes: `rounded-chip` 4px (chips), `rounded-control` 6px (buttons, inputs),
`rounded-panel` 8px (menus), `rounded-sheet` 10px (the sheet, cards, strips).

## Brand surfaces: sign-in, ocmgr.com and the docs

The signed-out screens (`SignIn.tsx`, `TwoFactor.tsx` and their CSS module)
are not drawn with the app's tokens. They share one look with ocmgr.com and
ocmgr.com/docs, so that a person arriving from the site lands somewhere that
looks the same. login.ocmgr.com (the private control plane's sign-in page) follows the same
rules, and the shared values (colours, tile, rail, column and control sizes)
live once in `packages/brand/tokens.css`, which both read. Everything in this
section applies only to those screens.

- **Wordmarks are tiles.** DATUM is five filled `#FF2D8A` tiles (72px, 3px
  gap, 6px radius; 52px on phones) and opens the form. Its letters are white,
  at 0.914 × the tile. OCMGR is five outlined tiles in one row (35px, 2px gap,
  3px radius) and sits in the left menu, lighter than DATUM so that DATUM gets
  the focus. Its tiles have no fill and a 1.5px black outline, drawn as an inset
  shadow because a 1.5px border can round down to 1px. Its letters are black, at
  0.77 × the tile. Both use Parkinsans 800, which appears nowhere else. The
  painted Datum is for posters and print, not screens.
- **Palette.** White `#FFFFFF` for the main column, grey `#E4E4E4` for fields
  and code boxes, menu grey `#D8D8D8` for the left menu (a step darker than any
  plane), black `#000000` for type, muted `#555555` for secondary text, and the
  one pink `#FF2D8A`. Pink words under 18px on white use `#B0175C`. No paper
  or ink textures.
- **Type.** Inter Tight throughout: headings 500 at −0.03em (40/44 on
  desktop, 32/36 on phones), body 400 at 16–18px. A single mono line (13px,
  `#555`) shows the workspace host under the heading. Menus never use mono.
- **The left menu.** 240px, `#D8D8D8`, 56px top padding. Links are Inter
  Tight 15px, 8px 12px padding. On phones it becomes a top bar: the OCMGR
  tiles at 28px and a white "Docs ↗" pill. The form column (440px) is
  top-aligned at the same 56px, so the tiles in the menu and the DATUM tiles
  share a top edge.
- **Controls are capsules.** Everything is 56px tall with a full pill radius.
  The email field is a borderless grey capsule. The primary action is a
  full-width pink pill with black text, never white on pink. Provider buttons
  are white pills with a 1.5px black inset ring and a 40px grey logo disc.
  Secondary actions are outline pills or plain links. The divider is a
  `#D2D2D2` hairline with "or with email" in mono 12px.
- **Two-factor codes** are six 56×64 grey boxes with a 16px radius (48×58 on
  phones); the focused box has a 2px black inset ring.
- **Focus** is a 2px `#FF2D8A` outline with an offset, rounded to the control.

The behaviour rules don't change with the look: the copy never says whether an
address has an account, only configured providers get a button, and there are
no passwords.

## Everything from the library

A screen is built from the components in `src/ui`, and draws its own markup
only for what is unique to its job (a chart, a graph, a review card). Each
pattern below has one component. The Paper design kit holds the same set:
Kit 02 and Kit 04 for the originals, and Kit 07 ("Datum · Library additions",
Dec 2026) for tabs, fields, tables, cards, states and page structure.

| Pattern | Component | Never |
| --- | --- | --- |
| Switch what a page shows | `TabBar`, `Tab`, `tabClass` (`ui/Tabs.tsx`) | A pink underline, filled chips |
| Filter one list | `Segmented` (`ui/LogTable.tsx`) | A row of buttons with one filled |
| Text, search, select, long text | `Field` around `TextInput`, `SearchInput`, `Select` or `Textarea` (`ui/Field.tsx`) | A raw `<input>` or `<select>`, even with `inputClass` |
| Yes or no, saved with the form | `Checkbox` (`ui/Checkbox.tsx`) | A native checkbox with its own classes |
| On or off, at once | `Switch` (`ui/Switch.tsx`) | A black switch, a checkbox drawn as one |
| Two to four choices with a sentence each | `RadioCard` (`ui/RadioCard.tsx`) | |
| Choices under one question | `FieldSet` (`ui/Field.tsx`) around `RadioCard`s or `Checkbox`es | A `<fieldset>` with its own legend style |
| A section's heading | `SectionHeading` (`ui/SectionHeading.tsx`) | A one-off `<h2>` size |
| Facts that belong together | `Card`, `PropertyRow` (`ui/Card.tsx`) | Rules between rows |
| Facts read one under another, in full | `FactList`, `FactRow` (`ui/Facts.tsx`) | A `<dl>` with its own grid |
| Rows of things | `Table` and its parts (`ui/Table.tsx`) | A raw `<table>` |
| A chart with nothing to draw yet | `ChartLoading`, `ChartMessage` (`ui/ChartFrame.tsx`) | A blank space, a red sentence |
| Something to act on now | `Callout` (`ui/Callout.tsx`) | A paragraph in a box |
| A part that didn't load | `LoadError` (`ui/LoadError.tsx`) | A new sentence or style |
| What a form or button answers | `ErrorLine`, `DoneLine` (`ui/FormMessage.tsx`), or a toast | A `<p role="alert">` of its own, red words |
| A part still loading | `Skeleton` (`ui/Skeleton.tsx`), one per line it stands for | `animate-pulse` in a screen |
| A status | `ResultDot` in a line or cell, `DotPill` beside a name, `StatusDot` alone (`ui/StatusDot.tsx`) | Coloured words, a dot drawn by hand |
| A share of a whole beside its number | `Meter` (`ui/Meter.tsx`) | A bar drawn by hand |
| A workspace | `WorkspaceAvatar` (`ui/WorkspaceAvatar.tsx`): its logo, or up to two initials on clay | A plain clay square, a vendor's image address |
| A thing with no photo | `Tile` (`ui/Tile.tsx`) | A letter in a box of its own size |
| Copy something | `CopyButton`, `CopyField`, `useCopy` (`ui/Copy.tsx`) | `navigator.clipboard`, a button that turns into "Copied" |
| A secret shown one time | `SecretOnce` (`ui/SecretOnce.tsx`) | A key in a plain paragraph |
| Optional detail | `Disclosure` (`ui/Disclosure.tsx`) | The browser's own triangle |
| One icon as a button | `IconButton` (`ui/primitives.tsx`) | An icon with no `aria-label` |
| The row under a list header | `Toolbar` (`ui/Toolbar.tsx`) | |
| Pick or act from a menu | `Menu`, `MoreMenu`, `MenuItem` (`ui/primitives.tsx`); `ActionMenu` (`ui/ActionMenu.tsx`) for a list of actions, some unavailable for a reason | A tick before the label, a count inside it, `selected` on an action |
| Explain a row in a list people pick from | `Tooltip` with `list`, and `dock` if the list scrolls (`ui/Tooltip.tsx`) | A bubble over the next row |
| A settings section | `SettingsSection` (`ui/SettingsSection.tsx`), `wide` around a table | Horizontal rules |
| A dialog or a side sheet | `Overlay` (`ui/Overlay.tsx`), with `SheetFooter` when a form is longer than the screen | A `role="dialog"` and a focus trap of its own |
| The top of a detail page | `DetailHero` (`ui/DetailHero.tsx`) | A hero of the screen's own |

`test/library-ratchet.test.ts` counts the hand-built copies that are left in
screens and fails when one is added. Moving a screen onto a component lowers
its ceiling in the same commit.

## Patterns

**Page header** (`PageHeader`). A list page shows title, summary and up to three
actions; its views go in a row under the header. A detail page shows a
breadcrumb and actions only, and its name goes in the hero below.

**Detail hero** (`DetailHero`). 56px avatar or icon tile, `text-hero` name with
its status beside it, a muted line of meta that wraps when it has to. At most
three actions on the right (primary last), or the tags. Admin actions go in
the ⋯ menu. The key facts strip goes under the hero. On a phone a long name
wraps, and the status goes under it when both do not fit on one line.

**Property card** (`Card`, `PropertyRow`). `SectionHeading level="card"`: the
title, a muted count, and an action right-aligned in `text-accent-text`. Then
label/value rows of 32px with the label in the 88px lane. Detail such as ids
and provenance goes in the card's `bg-panel` footer.

**Table.** Sticky `bg-ground` header row, `h-thead`, with 12px muted labels on one line
(shorten the label rather than wrap it); the sorted column's header is ink
with an arrow. Rows are `h-row` with `border-rule` between them and
`hover:bg-wash`. The name cell is an avatar or icon, then the name over one
muted line. The two anchors follow rule 5, every cell follows rule 9, and the
footer follows rule 6. A table never scrolls sideways at 1280px: give one
column no width so it takes the slack, and keep the fixed lanes under the
rest. A click anywhere in a row does what its `[data-row-link]` does: a link to
a page, or a button that opens a panel (`useRowLinks`). `TableMessage` holds
what the table says while it loads, when it fails and when it is empty. On a
phone a table has two lanes, a name over muted lines and a status over a time;
`PhoneTableHead` names them for a screen reader. When a panel beside the table
narrows it, drop columns with `useWidth` rather than with a CSS class: a day
heading or a footer still counts a column that CSS hides.
A fact whose column goes moves into the muted line under the name. When more
than one goes, `CellAnchor fold` gives each a line there, wrapped and never cut. A read that
fails never clears rows already on screen: `TableLoadError` goes above them for
a refresh and below them for a next page. A list that shows one page at a time
uses `usePages` and `useShownPage`, which keep the last good page until the one
asked for arrives. Filters folded away on a phone stay in
view as `FilterChip`s. A table whose columns come from a query (a report) uses
`columns="content"`, which sizes each column to its values and may scroll
sideways. Its text cells take `wrap`, because a cut value can't be read on a
touchscreen, and its headings show with no rows too. `Td kind="negative"` is for a number that went down.

**Toolbar** (`Toolbar`). `min-h-toolbar`, under the page header. Views or a segmented
control on the left, then filters; search, sort and columns on the right.
Everything in it is 32px tall.

**Search box** (`SearchInput` in `ui/Field.tsx`). One component for every
search: 32px, the 13px glass, 10px side padding, a muted noun placeholder,
`type="search"`. 220px wide in a toolbar; full width at the top of a picker or
a narrow column. Do not restyle an `<input>` to look like one.

**Field** (`Field` and `TextInput` in `ui/Field.tsx`). A 12px muted label
sits 6px above a 32px single-line control or a text area. A `TextInput` takes a
width and nothing else; `mono` is for a key, a URL or a query. An optional muted
hint goes below it. Fields in a form are 16px apart. A side sheet's form
groups them 28px apart under a 12px muted group label ("When", "Post to").

**Fact strip** (`FactStrip` and `Fact` in `ui/Facts.tsx`). Show four facts, up to five,
in one bordered `rounded-sheet` row (rule 6). Each has a 12px muted label above
a 20px semibold value with an optional muted note beside it. The member profile,
an organization, Settings → Usage and the destinations status all use it. Use
it wherever a screen would otherwise list numbers in sentences. A number is
never cut: a note that doesn't fit beside it goes under it, and `stack` turns
the strip into rows in a narrow pane.

**Fact list** (`FactList` and `FactRow` in `ui/Facts.tsx`). A muted label in a
116px lane with its value beside it, 10px between rows. The value wraps, because
a cut ID or address is no use. A row with no value is left out. For a receipt
or an attempt; a card uses `PropertyRow`.

**Log table** (`ui/LogTable.tsx`). A source's runs, a push source's intake log
and a destination's delivery attempts share one shape: time first (a log is
read by when, the one deliberate exception to rule 5), then what happened, then
the result as a dot and an ink word, then a duration, response or size in mono.
A failure's reason sits on its own muted line under the result, not in red. A
`Segmented` control above filters it (All / Failed), and a `bg-panel` footer
says how much is loaded and carries the one total that answers "is this
working".

**Side sheet** (`Overlay side`). One row's detail opens down the right edge so
the log stays readable beside it: a neutral callout when it failed, what was
sent or what arrived, then the delivery facts in a label lane.

**Sheet footer** (`SheetFooter`). A form longer than the screen keeps its buttons in
view: a hairline, a muted note on the left and the buttons on the right. The note
wraps, and goes above the buttons on a phone.

**Settings tab** (`SettingsSection`, `.settings-sections`). The tab title
(`SettingsHeading`) is 16px. Each section has a 13px semibold heading in a
220px lane on the left, with 40px before the controls. The lanes stack below
900px. Leave 28px (`gap-7`) between sections, with no rules.
The workspace's logo is the first section of General. It saves as soon as a file
is chosen, apart from the form under it.
A section that holds a table is `wide`: the heading goes above it, with its one
outline button on the right, and the table has the whole width.
A connection leads with what a person recognises (its name, when it was
connected and its health); identifiers such as the connection id and kind go
in a footer at the end.

**Group head** (`GroupHead`). `bg-panel`, 36px tall, 13px semibold label, `· N` muted.

**Segmented control** (`Segmented` in `ui/LogTable.tsx`). A grey track
(`bg-wash`, 2px padding, 8px radius), 32px tall overall. The selected segment
is raised (`bg-raised`, ring) and is never pink. Used for the period on Home,
source filters on a profile, All / Archived on Tags, and the period and
confidence on auto-merges. Two to four exclusive choices use this, not a row
of buttons with one filled in.

**Delivery bars.** A destination's week is one **stacked** bar per day:
delivered in `--color-faint` (today `--color-muted`) with failed in
`--color-danger` on top of it, so a day's height is its total. Two bars side
by side per day read as two series. A zero day is a 2px rule stub.

**Close.** A dialog, a side sheet and a panel close with one 32px icon button
(`CrossIcon`, `aria-label="Close dialog"`) top right. Not the word "Close",
and not "Esc".

**Empty value.** Show "—" when only a source can fill the value. When a
person can fill it, show a clickable "Add…" in muted, so it meets 4.5:1 contrast.

**Callout** (`Callout`). 7px radius, 12px left padding and 10px on the other
three sides. A dot, a 13px medium title, a muted detail line and one pink
link on the right. Use `accent` (pink wash) for something pink owns,
`neutral` (panel) for information and `attention` (panel, danger dot) for
a source or destination that needs fixing. One per screen. On a phone the
detail line wraps and a wide action goes under the words.

**Tabs** (`TabBar`, `Tab`, `tabClass`). 42px row, 20px apart, 13px labels; the
current one ink and semibold on a 2px ink underline, the rest muted; a count
follows in muted 12px. For a path or search change, use a router link with
`tabClass(selected)`, `activeOptions={{ exact: true, includeSearch: true }}`
and `aria-current="page"` on the current tab. For local state, use a `Tab` button.

**Section heading** (`SectionHeading`). Use `section` (16/22) for a page
section and `card` (13/16) inside a card. At most one muted sentence and
one action. In settings that action is an outline "Add noun" button. The action
goes under the title when it would leave the title less than 160px.

**Select and text area** (`Select`, `Textarea`). Both use the input rule and
the accent on focus. A native select is 32px tall with a muted chevron. `fit`
makes it as wide as its choice, for one inside a sentence.
A text area defaults to three rows with 8px of vertical padding.

**Checkbox and radio card** (`Checkbox`, `RadioCard`). A 14px box in the
accent with a 13px label and one muted line. Two to four choices that each
need a sentence are radio cards: the chosen one has an accent border and wash.
A choice between products has its logo or `Tile` as `icon`. `FieldSet` puts one
question above the choices, in the style of a field's label.

**Switch** (`Switch`). 36 × 20px, pink when on. It takes effect at once, or it is
the last choice before a sheet's submit. With a `label` it is a row: the words and
at most one muted line on the left, the switch on the right.

**Form message** (`ErrorLine`, `DoneLine`). What went wrong or what happened, in
13px on a line of its own by the button that caused it. An error is ink and read
out at once; the result of a success is muted. `onRetry` adds "Try again". Both
draw nothing with nothing to say, so pass `save.error?.message` as it is.

**Loading** (`Skeleton`). A `bg-wash` bar in the place and size of what is coming,
still when motion is reduced. The parent says what is loading (`role="status"`).

**Status** (`StatusDot`, `ResultDot`, `DotPill`). A 6px dot carries the colour and
the words stay ink. Green is working, red is broken, ink went wrong in a list
where red would shout, grey is waiting, pale grey is off, and an outline is not
set up yet.

**Copy** (`CopyButton`, `CopyField`, `useCopy`). The copy icon and "Copy", or
"Copy" and at most two more words. A toast says "Copied." When the browser
refuses, the toast says to select the text. A value to take somewhere else is a
`CopyField`: a read-only mono box with the button beside it.

**Secret** (`SecretOnce`). A key or signing secret that Datum shows one time: what
it is, one or two sentences on where it goes, the whole value, "Copy secret" and
"I’ve saved it". The value wraps, so nobody saves half of it. Send a request that
carries or returns a secret with `useSecretRequest` (`api/secret-request.ts`), never
`useMutation`, whose shared cache keeps both. `SettingsLeaveGuard` asks before
someone leaves without it, and nothing issues a second one while the first shows.

**Tile** (`Tile`). An icon or a first letter on `bg-wash`: 32px in a row, 40px at the
top of a sheet, 56px in a hero.

**Action menu** (`ActionMenu`). The ⋯ button at the end of a row. Its first row takes
focus when it opens. An action that can't be used now stays in the list, muted,
and says why on hover and on focus.

**Load error** (`LoadError`). "Couldn’t load <things>." in muted 13px and an
outline "Try again". `reason` adds the server's own sentence where a read can
be refused. Inline in a card, rail or toolbar; `block` in an empty
table or panel. No red: a failed load is not a danger.

**Disclosure** (`Disclosure`). A chevron, a 13px semibold title and muted meta
on the right; the content indents 20px under it.

**Chart states** (`ChartLoading`, `ChartMessage`). While a chart loads, four
gridlines and a grey line shape hold its space. A chart that failed or has no
rows says so in one ink sentence and one muted sentence, with "Show SQL" when
the query can be fixed. A chart that a person can’t read as a picture keeps its
values in a `Disclosure` under it.

**Icon button** (`IconButton`). 32px square, outline or ghost, one icon and a
required `label`.

## Checklist for a new or changed screen

1. The page title or hero name is the largest text on the screen, and nothing
   else competes with it.
2. Every section and card has a heading in sentence case, not mono caps.
3. Labels are muted, in a fixed lane. Values are ink.
4. Each repeated row has two anchors (rule 5), and its columns line up.
5. Row actions are hidden until hover or focus, unless there is only one row.
6. Long lists have a summary at the top and a footer at the bottom.
7. Pink appears only where rule 7 allows it. There is one primary button.
8. Charts follow the tint-then-full rule. Their colours come from
   `packages/chart-theme`.
9. Heights come from the measure tokens: rows, table heads, toolbars, footers
   and controls. No one-off pixel heights.
10. Nothing wraps to a second line that rule 9 says is one line. Try it with a
    long name, twenty tags and a seven-digit count.
11. Chip lists are capped with `More`. Searches are `SearchInput`. Form fields
    are `Field`, `Select`, `Textarea` and `Checkbox`. Tabs, tables, headings,
    cards, load errors and disclosures come from the library ("Everything from
    the library").
12. There are no mono capitals, no keyboard letters on buttons, and no
    paragraph where a label, a fact strip or a table would do (rule 10).
13. It reads correctly in dark mode: the layers get lighter as they come
   forward, there is no white text on pink, and no hard-coded hex values.
10. No message text, and emails are masked (ADR 0007, AGENTS.md).


### SAML setup (S5)

The S3 provider picker offers SAML 2.0 beside OIDC. S5 reuses the side sheet,
three-step progress, fields, copy controls, status text and removal confirmation.
The first save stays disabled and reveals the ACS URL, entity ID, metadata URL,
emailAddress NameID format and attribute names under “Copy into your identity
provider”. A `Segmented` control picks “Metadata URL” (the default), “Metadata XML”
or “Enter manually”. Display name previews “Continue with <name>”, default
SSO. Saved details show the IdP entity ID, SSO URL, SHA-256 fingerprints, expiry
and last refresh. Certificates within thirty days show an inline warning.
“Refresh metadata” uses the saved URL; it does not run on a timer. “Test sign-in”
opens a new tab and explains that the owner must finish there before choosing
“Turn on SSO”. The Security card reads “<name> · SAML”.
