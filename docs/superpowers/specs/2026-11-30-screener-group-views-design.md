# Screener group views (bars + map)

## Why

The assistant answers questions like "which US100 groups moved the same way
this week" by running a screen and grouping the matches itself. The answer is
a wall of text. The user wants to see the grouping, in the Screener panel,
not in the chat.

## Goals

- The assistant runs the screen as today, then sends its grouping.
- The Screener panel shows a **Groups** view: one bar per group, the average
  of one value column, sorted, with "up / total" per group (demo option 3a).
- A map button opens a **large popup** with a treemap: boxes grouped by
  group, colored by the value (demo option 4b).

## Non-goals

- No chart inside the assistant chat.
- No sector or market-cap data source. Groups come only from the assistant.
  Map boxes are all the same size.
- Groups are not saved with a screen and not persisted across reloads.

## Approaches considered

1. **Assistant sends the groups** (picked by the user). Works for any list,
   no new data source. Only available after an assistant run.
2. A fixed sector list in the app: stable, but misses symbols.
3. Fetch sector and market cap from Yahoo: full coverage and real box sizes,
   but adds an outside data source and a cache.

## Design

- **New action `screen.group`** (assistant tool `screen_group`), called after
  `screen_run`: `{ column, groups: [{ name, epics }] }`. It writes the groups
  onto the Screener draft for the focused broker, next to the result it
  describes. It fails if there is no result, if `column` is not one of the
  run's columns, or if no epic matches. Epics not in the result are dropped
  and reported. Matches in no group go to "Other". Undo puts the old draft
  back. The change offers "Open in Screener".
- **Draft**: `ScreenerDraftState.groups: { column, groups } | null`. Any new
  run (panel or assistant) or a loaded screen clears it.
- **Panel**: when the result has groups, the summary row gets a
  `List | Groups` toggle and a map button. Groups view: bars on a diverging
  axis (teal up, red down, the chart's candle colors), the average on the
  right, "up/total" beside it. Clicking a bar shows the List filtered to that
  group, with a chip to clear the filter.
- **Map popup**: a large modal over the app. Squarified treemap, one equal
  box per stock, grouped, colored on a diverging scale (gray at 0, clamped at
  the 95th percentile of |value|). Hover shows a Tooltip. Clicking a box
  opens that chart at the screen's timeframe and closes the popup. Escape or
  × closes it.
- **Prompt**: tell the assistant to call `screen_group` after `screen_run`
  when it groups the results in its answer.

## Left to the builder

File layout, CSS, exact sizes.
