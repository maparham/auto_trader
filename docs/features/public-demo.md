# Public demo

Signed-out visitors get the real app on whatever layout an admin last
published, served on the broker the payload names: a publish names the
publishing workspace's OWN broker (`getPersistBroker()`), so symbols,
drawings and scope keys are published as they are, with no remap. Payloads
from before the `broker` field existed fall back to dukascopy. The demo
principal may read dukascopy, yfinance and the live publish's broker
(`deps.demo_brokers()`), restricted ones like Capital included, using the
server's own login; that broker is cached in-process (`_demo_live_broker`,
one uvicorn worker) and refreshed by publish. `/api/brokers` lists it to
demo visitors as a data-only account; its exec accounts stay hidden.
Demo mode names only open sources (dukascopy, nobitex): Yahoo, Capital,
IG and MT5 data is not licensed for public display, so `demoHidesSource()`
(lib/trading.ts) blanks their name in the chart legend, the mobile source
chip, symbol search and the degraded-data pill. Named sources get a short
"Data source" tooltip in the legend.
Demo sessions never persist their account pin (`activeAccount`
keys are not workspace-prefixed, so a `?demo=preview` tab would otherwise
leak `<broker>:data` into the admin's real seed). Drawings and indicators
stay editable but are
session-local, round-tripping through localStorage instead of the backend.
In hosted mode, an unauthenticated request that matches a narrow GET-only
allowlist (`api/demo_access.py`:
candles, markets, brokers, market details, the demo snapshot) runs as the
shared `demo` principal instead of getting a 401; every other route keeps
its normal auth, so `POST /api/admin/demo/publish` and `/api/alerts` still
401 with no token. Any broker outside `demo_brokers()` on an allowlisted path is
refused with a scoping message, not a generic 403. A per-IP token bucket in
`api/demo_limit.py` throttles the surface, tunable without a restart via
`DEMO_RATE_PER_MIN` (default 120) and `DEMO_RATE_BURST` (default 40).

Besides Settings > Public demo, the layout dropdown carries an admin-only
per-row quick publish (`LayoutManager.tsx`, 🌐 icon, inline confirm): it
publishes JUST that layout via `publishDemoLayoutOnly` /
`captureDemoLayoutFor` (index shrunk to that one row, default pointer set to
it) and carries the live demo's watchlist and canned backtests forward
unchanged, so the Settings panel stays the only place those are edited.

Publishing happens from Settings > Public demo, admin-only: it bundles the
current layout, an optional watchlist and a list of named backtests into a
payload and writes it as a new row in `core/demo_store.py`, an append-only,
versioned
store (its own SQLite file, path from `DEMO_DB`) where the latest row always
wins. There is exactly ONE live demo and publishing replaces it: the panel
shows when the live one went out and nothing else. The older rows survive on
disk for hand recovery, but no UI and no endpoint reads them (a version list
whose "roll back" appended yet another version read as a bug, so both the
list and `POST /rollback` are gone). "The layout" is the saved
layout INDEX, the DEFAULT pointer and each layout BODY, plus every cell's
scope content (drawings, indicators, indicatorConfig, avwap, view flags)
under a `scope:` marker key that `demoSnapshot.ts` maps back to the
unprefixed `auto-trader.<scope>.<suffix>` keys; run pointers
(`backtest.`/`sweep.`) and `snapshotMeta` are deliberately dropped, since a
demo visitor cannot fetch them. Publishing is refused with no saved layout,
with no default layout (a visitor's fresh browser falls through to
`defaultLayoutId`), and over a size ceiling the visitor's localStorage
cannot hold; a default layout carrying no scope content warns once and
publishes on a second click. On the frontend, `DemoApp`
is what `SignedOut` boots instead of the sign-in card; it seeds the
published layout (falling back to App's own default chart when nothing has
been published yet) and flips a one-way `isDemoMode()` latch before `App`
mounts. `?sign_in=1` bypasses `DemoApp` and reaches the sign-in card
directly, and `?demo=preview` (Settings > Public demo > View) boots the same
`DemoApp` for a SIGNED-IN admin, so checking a publish no longer means
signing out. That is only safe because `lib/demoPreview.ts` moves the whole
workspace namespace aside for the tab: `workspaceKeys.ts` picks
`auto-trader-preview` over `auto-trader` when the param is present, decided
at module-init time from the URL so every `${PREFIX}.x` constant in the app
agrees. Seeding the demo layout therefore cannot land on the admin's real
keys, exiting just deletes the preview namespace, and demo mode keeps the
backend mirror off throughout. Demo sessions never touch `/api/state` or dial `/ws/state`;
`isDemoMode()` gates both out of `persist/core.ts`, so drawing and indicator
edits round-trip through localStorage only and survive a reload without ever
reaching the backend.
