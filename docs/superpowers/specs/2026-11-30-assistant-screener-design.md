# Assistant runs the Screener

## Intent

Let the in-app assistant answer "which of my tabs have RSI under 30 on 4H?"
or "run my oversold screen" by running a real screen, and leave that screen
filled in the Screener panel so the user can see, tweak, re-run or save it.

## Goals

- `screen_list`: saved screens for the focused chart's broker.
- `screen_run`: run a saved screen (by id) or an ad hoc one (all tabs or a
  symbol list, timeframe, condition, optional columns, include open bar).
  Chart indicator refs (`RSI.bullDiv`) resolve from the focused chart, as
  in the panel. Returns matches, skipped and stats to the model.
- The run lands in the Screener's per-broker draft (`lib/screenerDraft.ts`),
  result included; the turn shows an "Open in Screener" button.
- Undo restores the previous draft.

## Non-goals

No rename or delete of screens from the assistant. No "Selected tabs"
source (the model names symbols instead).

## Follow-up (same day)

- `screen_save`: save the last run as a new screen, or over a saved one by
  id. Undo deletes the new one or restores the old version.
- Phone: `screen_list` and `screen_run` only, results in the chat (no panel,
  no tabs, no save).

## Constraints

- Only one side panel is open at a time, so the assistant can't open the
  Screener mid-turn without closing its own chat. It writes the draft
  instead; the user opens the panel from the button.
- Screens use the rule grammar (`compile_screen` = parse + validate), so
  `describe_rules`/`validate_rule` apply.
- The registry action is shared with the MCP bridge.

## Approaches

1. Drive the open panel (user's first pick): blocked by the one-side-panel
   rule; the chat would close.
2. Headless in chat: no panel trail, user can't keep the screen.
3. Chosen: a `screen.run` action
   that writes into the panel's draft store.

## Design

- The action has its own start + poll loop; the panel keeps its run() (its
  supersede logic is not worth moving for this).
- `agent/actions/screener.ts`: `screen.list`, `screen.run`; a provider set by
  App supplies open-tab epics and price side.
- `assistant/tools.ts`: `screen_list`, `screen_run`; `undo.ts` captures the
  prior draft. `Change.opens = "screener"` shows the button.
- Results to the model are capped (first 50 matches, 20 skipped).
