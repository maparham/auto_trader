"""Shared singletons and infrastructure for the API.

These module globals are the coupling point: app.py and every router import the
SAME objects/functions from here so there is one broker registry, one circuit
breaker, and one candle-fetch path. They are plain module globals (NOT FastAPI
`Depends`) — `_registry` in particular is reassigned by lifespan on startup, so
users that touch it directly read it as `deps._registry` at call time (importing
the name by value would capture the startup `None` forever).
"""

from __future__ import annotations

import asyncio
import logging
import os
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import TypeVar

import httpx
from fastapi import HTTPException, Query, Request

from chartkar.api.auth import auth_enabled
from chartkar.api.demo_access import is_demo_request
from chartkar.api.guard import COMPUTE_ONLY_ENV
from chartkar.brokers.base import ExecutionBroker, MarketDataBroker
from chartkar.brokers.capital_stream import SECONDS_INTERVALS
from chartkar.brokers.ig import IGAllowanceExceeded, IGBroker
from chartkar.brokers.paper_exec import PaperExecutionBroker
from chartkar.brokers.registry import BrokerRegistry
from chartkar.core.broker_health import (
    CAUSE_BLOCKED,
    CAUSE_BROKER,
    BrokerBlocked,
    BrokerDown,
    BrokerHealth,
    BrokerLoggedOut,
    BrokerReconnecting,
    BrokerTimeout,
    BrokerUnavailable,
    UnknownEpic,
)
from chartkar.core.candle_aggregate import (
    DERIVED,
    base_count_for,
    bucket_end,
    bucket_open,
    fold,
    is_derived,
)
from chartkar.core import candle_timing
from chartkar.core.candle_cache import CANDLE_CACHE
from chartkar.core.timeframe import canonicalize
from chartkar.core.models import Candle, Resolution
from chartkar.core.tick_store import TICK_STORE

log = logging.getLogger(__name__)

# The broker registry: named data brokers (keyed "capital") and execution brokers
# (keyed "capital:paper"). Built once in lifespan so each broker reuses its
# ~10-min session across requests — a fresh broker per request would re-auth every
# time and trip the session rate limit (1 req/s on /session). Adding a broker is a
# new register() in build_registry(), no route edits.
_registry: BrokerRegistry | None = None


def get_data(broker_id: str) -> MarketDataBroker:
    """The market-data broker for a broker id ("capital"). 404 if unknown."""
    assert _registry is not None, "registry not initialised"
    return _registry.get_data(broker_id)


def default_broker_id() -> str:
    """The data broker a request that names none lands on (capital when
    registered, else the first registered broker — see default_data_id)."""
    assert _registry is not None, "registry not initialised"
    return _registry.default_data_id()


def request_is_admin(obj) -> bool:
    """Admin flag for a Request OR WebSocket: True when auth is off (local
    dev), else whatever the auth layer stamped (absent = False, fail closed)."""
    if not auth_enabled():
        return True
    return bool(getattr(obj.state, "is_admin", False))


def request_is_render(obj) -> bool:
    """True when this Request OR WebSocket authenticated with the internal
    render token (headless snapshot page). The auth layer bounds that
    principal to GET/HEAD with is_admin False; this flag only widens
    resolve_broker so the page can READ restricted-broker market data —
    the alerted user's chart is usually on one."""
    return bool(getattr(obj.state, "is_render", False))


# The credential-free data brokers the anonymous demo principal may always
# touch. Dukascopy is the historical default (payloads published before the
# broker field existed serve on it). Besides these, the demo may read the ONE
# broker the live publish names (demo_brokers()), since a publish is served on
# the broker its layout came from, restricted ones (capital, ig, mt5) included.
DEMO_BROKERS = frozenset({"dukascopy", "yfinance"})

# Broker the live demo publish names: None until first read, "" when nothing
# is published. One uvicorn worker, so a process cache stays correct;
# routers/demo.py's publish refreshes it.
_demo_live_broker: str | None = None


def is_real_money_feed(broker_id: str) -> bool:
    """True when the data broker belongs to a real-money account. The demo is
    never served on one: visitors would share the live trading session."""
    assert _registry is not None, "registry not initialised"
    return any(
        key.split(":", 1)[0] == broker_id and ex.is_real_money
        for key, ex in _registry.exec.items()
    )


def set_demo_live_broker(broker_id: str) -> None:
    global _demo_live_broker
    _demo_live_broker = broker_id


def demo_live_broker() -> str:
    """The broker the live demo publish is served on ("" when none)."""
    global _demo_live_broker
    if _demo_live_broker is None:
        import json

        from chartkar.core.demo_store import get_demo_store

        latest = get_demo_store()._latest_sync()
        _demo_live_broker = (
            json.loads(latest[1]).get("broker", "dukascopy") if latest else ""
        )
    return _demo_live_broker


def demo_brokers() -> frozenset[str]:
    """Every data broker the anonymous demo principal may read."""
    live = demo_live_broker()
    return DEMO_BROKERS | {live} if live else DEMO_BROKERS


def resolve_broker(request: Request, broker_id: str) -> str:
    """Resolve a caller-supplied broker id (possibly empty) to a data broker
    this request may use; 403 for non-admin access to a restricted broker.
    The anonymous demo principal is pinned to demo_brokers()."""
    assert _registry is not None, "registry not initialised"
    if is_demo_request(request):
        bid = broker_id or demo_live_broker() or "dukascopy"
        if bid not in demo_brokers():
            raise HTTPException(
                403, "demo access is limited to the published demo's data source"
            )
        if _registry.is_restricted(bid):
            # A login broker runs on the server's own session: no pattern
            # scans (one POST fans out into many history calls), and all
            # visitors share one request budget.
            from chartkar.api.demo_limit import demo_upstream_ok

            if request.method == "POST":
                raise HTTPException(403, "pattern search is not available in this demo")
            if not demo_upstream_ok(bid):
                raise HTTPException(429, "demo is busy, try again in a minute")
        return bid
    if request_is_admin(request):
        return broker_id or _registry.default_data_id()
    bid = broker_id or _registry.default_data_id(unrestricted_only=True)
    if _registry.is_restricted(bid) and not request_is_render(request):
        raise HTTPException(403, f"broker '{bid}' requires admin access")
    return bid


def require_admin(request: Request) -> None:
    """Router-level dependency: the whole exec/dealing surface is admin-only
    in hosted mode (the paper book and dealing accounts are global)."""
    if not request_is_admin(request):
        raise HTTPException(403, "dealing requires admin access")


def require_admin_console(request: Request) -> None:
    """Router-level dependency for /api/admin/*. Deliberately separate from
    require_admin: that one's 403 copy is pinned by the dealing tests."""
    if not request_is_admin(request):
        raise HTTPException(403, "admin access required")


def broker_query(request: Request, broker: str = Query("")) -> str:
    """The ?broker= param as a route dependency: resolves the default and
    enforces the admin gate (see resolve_broker)."""
    return resolve_broker(request, broker)


def current_user(request: Request) -> str:
    """The verified user id the auth middleware stamped on this request
    ('dev' in local mode). The only sanctioned way routes read it."""
    return request.state.user_id


# Per-broker circuit breaker shared by every data-broker route. Keeps one down or
# slow broker from holding shared connection slots and starving the others — see
# chartkar.core.broker_health.
# MT5 fetches deep history slowly, so it gets a much larger wall-clock budget than
# the default 8s. The cost is paid ONCE per symbol+resolution: the result populates
# the sqlite candle cache and every load after serves from it (incl. across
# restarts). Scoped to mt5-self so a hang can't stall the others.
# Dukascopy downloads and decodes day tick files, so even a small cold minute-window
# fetch routinely exceeds 8s; like MT5 the cost is paid once and then the candle
# cache serves it.
BROKER_HEALTH = BrokerHealth(per_key_timeout={"mt5-self": 60.0, "dukascopy": 45.0, "nobitex": 30.0})

T = TypeVar("T")


def broker_blocked_http(label: str, e: BrokerBlocked) -> HTTPException:
    """The 503 for a network-path-blocked broker (WAF interstitial upstream).

    Shared by guarded() and the execution routes (which bypass the breaker).
    The X-Broker-Blocked marker header is the frontend's structural signal —
    no string matching on detail — and is exposed via CORS in app.py."""
    return HTTPException(
        503,
        f"{label}: blocked by your network (restricted internet connection) — {e}",
        headers={"X-Broker-Blocked": "1", "X-Failure-Cause": CAUSE_BLOCKED},
    )


def broker_down_http(label: str, e: BrokerDown) -> HTTPException:
    """The 503 for a broker whose own edge reports an outage (BrokerDown).

    Shared by guarded() and the execution routes. X-Failure-Cause tells the
    frontend the broker is at fault, so it says so instead of blaming the
    user's network or our server. A BrokerLoggedOut carries a message written
    for the user, so it goes out bare and X-Broker-Message tells the frontend
    to show it as is."""
    if isinstance(e, BrokerLoggedOut):
        return HTTPException(
            503, str(e), headers={"X-Failure-Cause": CAUSE_BROKER, "X-Broker-Message": "1"}
        )
    return HTTPException(
        503, f"{label}: {e}", headers={"X-Failure-Cause": CAUSE_BROKER}
    )


def _cause_headers(cause: str) -> dict[str, str]:
    return {"X-Failure-Cause": cause}


def broker_error_http(prefix: str, e: Exception) -> HTTPException:
    """The 502 for an unclassified broker-call failure, detail "<prefix>: <e>".

    Names the broker as the cause only when it plainly is: the connection
    failed or hung (httpx.TransportError, which includes timeouts) or the
    broker answered 5xx. A 4xx is the broker answering, and anything else may
    be our own bug, so neither gets a cause (the frontend keeps its generic
    wording rather than claiming the broker is down)."""
    on_broker = isinstance(e, httpx.TransportError) or (
        isinstance(e, httpx.HTTPStatusError) and e.response.status_code >= 500
    )
    return HTTPException(
        502, f"{prefix}: {e}", headers=_cause_headers(CAUSE_BROKER) if on_broker else None
    )


async def guarded(
    broker_id: str, factory: Callable[[], Awaitable[T]], label: str
) -> T:
    """Run a data-broker call under the circuit breaker, mapping its states to HTTP.

    A broker whose breaker is open fast-fails as 503 (so its requests don't hold
    connections and block healthy brokers); a call that exceeds the wall-clock
    budget is a 504; other broker errors stay 502. Deliberate HTTPExceptions
    (e.g. a 404 from an unknown epic) pass through unchanged. IG's historical-data
    allowance being spent is a 429 with a clear, actionable message — and it does
    NOT trip the breaker (the broker is healthy; only REST history is locked out)."""
    try:
        # BrokerReconnecting is `ignore`d at the breaker: a broker self-healing a
        # wedged socket (only MT5 raises it, via its own rebuild path) is transient
        # and owns its recovery — it must not count toward tripping the SHARED
        # breaker, which would pin every other call for that broker into cooldown.
        # BrokerBlocked is `ignore`d too: the WAF interstitial answers instantly
        # (no held connection slot, so nothing for the breaker to protect), and
        # keeping it out of the breaker means every poll surfaces the specific
        # "your network is blocking the broker" 503 instead of degrading to the
        # generic BrokerUnavailable message once the breaker opens.
        # UnknownEpic is `ignore`d: the broker answered, it just has no such
        # symbol, so a tab still naming another broker's symbols must not open
        # the breaker for every other call.
        return await BROKER_HEALTH.run(
            broker_id,
            factory,
            ignore=(IGAllowanceExceeded, BrokerReconnecting, BrokerBlocked, UnknownEpic),
        )
    except UnknownEpic as e:
        raise HTTPException(404, f"{label}: unknown epic '{e}'") from e
    except BrokerBlocked as e:
        raise broker_blocked_http(label, e) from e
    except BrokerDown as e:
        raise broker_down_http(label, e) from e
    except IGAllowanceExceeded as e:
        raise HTTPException(
            429,
            "IG historical-data limit reached — resets weekly. "
            "Live prices still stream.",
        ) from e
    except BrokerReconnecting as e:
        raise HTTPException(
            503, f"{label}: broker '{broker_id}' reconnecting — retry shortly"
        ) from e
    except BrokerUnavailable as e:
        raise HTTPException(
            503,
            f"{label}: broker '{broker_id}' temporarily unavailable",
            headers=_cause_headers(e.cause),
        ) from e
    except BrokerTimeout as e:
        raise HTTPException(
            504, f"{label}: broker '{broker_id}' timed out",
            headers=_cause_headers(e.cause),
        ) from e
    except HTTPException:
        raise
    except Exception as e:
        raise broker_error_http(f"{label} failed", e) from e


async def load_alert_bars(
    broker_id: str, epic: str, resolution: str, side: str, count: int
) -> tuple[list[Candle], bool]:
    """Alert-engine loader: the most recent `count` native bars through the
    same candle cache the charts read. Returns (bars, degraded); degraded
    means the broker fetch failed and cached bars were served, which the
    alert hub treats as a failure. A derived timeframe (1 month) folds its
    base series like the candles API does."""
    rule = DERIVED.get(resolution)
    if rule is not None:
        if isinstance(get_data(broker_id), IGBroker):
            raise ValueError(f"{resolution}: derived timeframes not supported for IG yet")
        base, deg = await load_alert_bars(
            broker_id, epic, rule.base.value, side, base_count_for(rule, count)
        )
        return fold(base, rule)[-count:], deg
    res = Resolution(resolution)
    broker = get_data(broker_id)

    async def fetch_recent(n: int):
        return await guarded(
            broker_id, lambda: broker.get_recent_candles(epic, res, n, side), "alert bars"
        )

    degraded: dict = {}
    bars = await CANDLE_CACHE.recent(
        (broker_id, epic, res.value, side), res.seconds, count, fetch_recent, degraded=degraded
    )
    return bars, bool(degraded)


def get_exec(account: str) -> ExecutionBroker:
    """The execution broker for an account key ("capital:paper").

    The account is an explicit per-call parameter — never an ambient server
    default — so a request can't be routed to the wrong account by stale shared
    state. 422 if unknown."""
    assert _registry is not None, "registry not initialised"
    return _registry.get_exec(account)


# How often the paper trigger driver checks resting limits / SL / TP against the
# latest tick. 0.5s keeps fills/closes feeling prompt without busy-looping; finer
# than this can't help much since paper marks off the (≤1s) tick stream anyway.
_TRIGGER_INTERVAL = 0.5


# Key prefix for the trades-changed push on the /ws/state channel. The frontend
# refetches positions/orders only when it sees this — replacing the periodic poll.
TRADES_DIRTY_PREFIX = "__trades__:"


async def _run_paper_triggers(broker: PaperExecutionBroker, account: str) -> None:
    """Drive the paper executor's limit/SL/TP triggers off the live tick stream.
    When a trigger changes the book, push a 'trades changed' notification so the
    frontend refetches once — no periodic polling."""
    # Late import to avoid a module-load cycle (routers.state has no deps needs,
    # but importing it here at load time would still couple the two files).
    from .routers.state import _broadcast_state_all

    while True:
        await asyncio.sleep(_TRIGGER_INTERVAL)
        try:
            if await broker.check_triggers():
                # Paper trading accounts aren't yet per-user partitioned (that's
                # later partitioning work): every signed-in user shares the same
                # book, so the dirty ping goes to ALL subscribers. (Broadcasting
                # to DEV_USER_ID would reach nobody in hosted mode — subscribers
                # are keyed by Clerk ids — leaving positions panels stale after
                # a trigger fires, with no poll to fall back on.)
                await _broadcast_state_all(
                    {"key": f"{TRADES_DIRTY_PREFIX}{account}", "origin": ""}
                )
        except Exception:  # never let one bad tick kill the driver
            log.exception("paper trigger check failed")


def _parse_resolution(raw: str) -> Resolution:
    """Validate a native Capital resolution string (422 on anything else).

    Replaces FastAPI's automatic enum coercion, which we dropped so seconds
    intervals can be handled explicitly instead of 422-ing before the handler."""
    try:
        return Resolution(raw)
    except ValueError:
        raise HTTPException(422, f"unknown resolution '{raw}'") from None


def _reject_symbol_fetch_on_compute_host(epic: str, resolution: str) -> None:
    """A COMPUTE_ONLY host (the remote Fly compute node) must never source market
    data itself — every bar it needs is shipped in the request (base candles inline,
    higher timeframes in req.htfCandles). Reaching a symbol fetch at all means a bar
    was NOT shipped, so fail loudly here.

    This blocks BEFORE the candle cache, not just the broker call: the cache is never
    populated on a compute-only host, and its window() swallows a fetch exception when
    partial rows happen to exist (returning stale/incomplete bars) — which would let a
    sweep run on wrong higher-timeframe data instead of failing."""
    if os.environ.get(COMPUTE_ONLY_ENV) == "1":
        raise HTTPException(
            503,
            f"compute host has no shipped bars for {epic} {resolution} and must not "
            "source them itself; higher-timeframe bars must be provided in the request",
        )


async def _timed_guarded(
    broker_id: str, factory: Callable[[], Awaitable[T]], label: str
) -> T:
    """guarded(), timed into the current /api/candles record as "broker"
    (candle_timing; it includes any login and rate-limiter wait, which are
    also reported on their own)."""
    with candle_timing.span("broker"):
        return await guarded(broker_id, factory, label)


async def _fetch_symbol_candles(
    broker_id: str,
    epic: str,
    resolution: str,
    bars: int,
    from_ts: int | None,
    to_ts: int | None,
    price_side: str,
    degraded: dict | None = None,
    budget_s: float | None = None,
    partial: dict | None = None,
    max_fill_chunks: int | None = None,
) -> list[Candle]:
    """Fetch raw candles for one epic against one broker: seconds (tick recorder),
    derived (folded from cached base series), or native (cache/broker). Raises the
    same HTTPExceptions as before for bad brokers/windows/IG-derived; does NOT
    raise the native-path "no data at all" 404 — that decision stays with the
    caller (a symbol's emptiness may or may not be fatal depending on context).

    `degraded` (optional out-param, see CandleCache.window): set when the broker
    fetch failed but the cache served bars anyway — the route turns it into the
    X-Candles-Degraded response header so clients can tell "possibly short cached
    data during an outage" apart from "this is all the data there is".

    `budget_s` / `partial` (see CandleCache.window): a fill time budget and the
    out-param that says the budget, not a failure, ended it. Left None by every
    caller that needs the data to be COMPLETE (backtests, expression evaluation,
    strategy runs) and set by the interactive chart routes, where a request that
    never returns is worse than one that returns what it has and says so.

    `max_fill_chunks` (see CandleCache.window): the most fill chunks a windowed
    read will pay for before it would rather have the window on its own. Left
    None by every caller that needs history to be CONTIGUOUS and cached, and set
    by the interactive chart route, where a jump to a date a year below the cache
    is a peek at one screen of bars, not a reason to download the year."""
    # Resolve an unnamed broker BEFORE anything keys off broker_id (breaker,
    # candle cache, tick store) so an empty id never becomes a cache key.
    broker_id = broker_id or default_broker_id()
    # One canonical key per timeframe (MINUTE_120 and HOUR_2 share a cache);
    # raises TimeframeError -> 422 for anything the grammar rejects.
    resolution = canonicalize(resolution)
    _reject_symbol_fetch_on_compute_host(epic, resolution)
    if resolution in SECONDS_INTERVALS:
        return await TICK_STORE.bars(broker_id, epic, SECONDS_INTERVALS[resolution], bars)
    if is_derived(resolution):
        # Non-native timeframes (3m, 6H, 2D, 2W, 4M, 1Y, ...) fold the cached base
        # series on read. The cache only ever sees the native base series (no
        # derived rows), so its backfill gives us full history.
        rule = DERIVED[resolution]
        base = rule.base
        base_key = (broker_id, epic, base.value, price_side)
        base_seconds = base.seconds
        broker = get_data(broker_id)  # 404 on unknown broker (not a breaker failure)
        # IG daily bars open at 22:00–23:00 UTC the prior calendar day, so folding
        # them by calendar date would shift every month/year bucket a session early
        # (wrong OHLC). Block derived on IG until session-aware bucketing exists —
        # matches the /ws/candles derived guard; the chart keeps its native view.
        if isinstance(broker, IGBroker):
            raise HTTPException(
                422, f"{resolution}: derived timeframes not supported for IG yet"
            )

        async def fetch_range(start_dt, end_dt):
            return await _timed_guarded(
                broker_id,
                lambda: broker.get_candles(epic, base, start_dt, end_dt, price_side),
                "data fetch",
            )

        async def fetch_recent(n):
            return await _timed_guarded(
                broker_id,
                lambda: broker.get_recent_candles(epic, base, n, price_side),
                "data fetch",
            )

        if from_ts is not None and to_ts is not None:
            if from_ts > to_ts:
                raise HTTPException(422, "from_ts must be <= to_ts")
            # Snap the window OUTWARD to whole bucket boundaries so every folded
            # bucket is complete. Otherwise a window cutting mid-month yields a
            # partial month bar that collides (same open ts, different OHLC) with
            # the full one on scroll-back prepend — chart corruption. `end` stops
            # 1s short of the next bucket so the next bucket's first base bar isn't
            # pulled into a spurious partial.
            try:
                start = datetime.fromtimestamp(bucket_open(from_ts, rule), tz=timezone.utc)
                end = datetime.fromtimestamp(bucket_end(to_ts, rule) - 1, tz=timezone.utc)
            except (OverflowError, OSError, ValueError) as e:
                raise HTTPException(422, f"from_ts/to_ts out of range: {e}") from e
            base_bars = await CANDLE_CACHE.window(
                base_key, base_seconds, start, end, fetch_range, degraded=degraded,
                budget_s=budget_s, partial=partial, max_fill_chunks=max_fill_chunks,
            )
            return fold(base_bars, rule)
        base_bars = await CANDLE_CACHE.recent(
            base_key, base_seconds, base_count_for(rule, bars), fetch_recent,
            degraded=degraded,
        )
        folded = fold(base_bars, rule)
        # Match the native path: only 404 when no window was requested at all (a
        # bad epic). A partial-window request (from_ts only) may legitimately be
        # empty and should return an empty 200, not a hard error.
        if not folded and from_ts is None:
            raise HTTPException(
                404, f"no data for epic '{epic}' (unknown epic or no history)"
            )
        return folded[-bars:]
    resolution = _parse_resolution(resolution)
    broker = get_data(broker_id)  # 404 on unknown broker (not a breaker failure)
    key = (broker_id, epic, resolution.value, price_side)
    res_seconds = resolution.seconds

    async def fetch_range(start_dt, end_dt):
        # Keep the circuit breaker around the actual broker call so one down broker
        # can't starve the others (see guarded()).
        return await _timed_guarded(
            broker_id,
            lambda: broker.get_candles(epic, resolution, start_dt, end_dt, price_side),
            "data fetch",
        )

    async def fetch_recent(n):
        return await _timed_guarded(
            broker_id,
            lambda: broker.get_recent_candles(epic, resolution, n, price_side),
            "data fetch",
        )

    if from_ts is not None and to_ts is not None:
        # Validate the window before hitting the cache/broker: an out-of-range epoch
        # would crash datetime.fromtimestamp (surfaced as a confusing 502), and an
        # inverted window would silently return an empty 200. Both are client
        # errors -> 422.
        if from_ts > to_ts:
            raise HTTPException(422, "from_ts must be <= to_ts")
        try:
            start = datetime.fromtimestamp(from_ts, tz=timezone.utc)
            end = datetime.fromtimestamp(to_ts, tz=timezone.utc)
        except (OverflowError, OSError, ValueError) as e:
            raise HTTPException(422, f"from_ts/to_ts out of range: {e}") from e
        loaded = await CANDLE_CACHE.window(
            key, res_seconds, start, end, fetch_range, degraded=degraded,
            budget_s=budget_s, partial=partial, max_fill_chunks=max_fill_chunks,
        )
    else:
        loaded = await CANDLE_CACHE.recent(
            key, res_seconds, bars, fetch_recent, degraded=degraded
        )
    return loaded
