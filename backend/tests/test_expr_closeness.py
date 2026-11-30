import math
from datetime import datetime, timezone

from auto_trader.core.models import Candle
from auto_trader.strategy.expr import nodes as N
from auto_trader.strategy.expr.closeness import (
    Norm,
    aggregate_to_display,
    avg_abs_gap,
    group_closeness,
    ramp,
    row_closeness,
    row_gap_series,
    scale_series,
    signed_gap,
)
from auto_trader.strategy.expr.parser import parse


def test_signed_gap_orientation():
    # ">": fires when left > right, so gap = left - right
    assert signed_gap(">", 101, 100) == 1
    assert signed_gap(">=", 100, 100) == 0
    # "<": fires when left < right, so gap = right - left
    assert signed_gap("<", 99, 100) == 1
    assert signed_gap("<=", 100, 100) == 0
    # "==": symmetric, zero exactly when equal and negative either side of it,
    # so ramp() warms toward 1 as the operands converge (same shape as Cross).
    assert signed_gap("==", 100, 100) == 0
    assert signed_gap("==", 101, 100) == -1
    assert signed_gap("==", 99, 100) == -1
    # any None -> None
    assert signed_gap(">", None, 100) is None
    assert signed_gap(">", 100, None) is None
    assert signed_gap("==", None, 100) is None


def test_ramp_shape():
    # firing (gap >= 0) -> 1
    assert ramp(0.0, 5.0) == 1.0
    assert ramp(2.0, 5.0) == 1.0
    # halfway short -> 0.5
    assert ramp(-2.5, 5.0) == 0.5
    # one full scale short -> 0
    assert ramp(-5.0, 5.0) == 0.0
    # beyond a scale -> clamped to 0
    assert ramp(-6.0, 5.0) == 0.0
    # undefined inputs -> None
    assert ramp(None, 5.0) is None
    assert ramp(-1.0, None) is None
    # non-positive or NaN scale -> None (can't normalize)
    assert ramp(-1.0, 0.0) is None
    assert ramp(-1.0, math.nan) is None


def test_avg_abs_gap_rolling_window_full_only():
    gaps = [-2.0, 1.0, -3.0, 2.0]
    # window 2: first bar has no full window -> None; then mean of |last 2|
    out = avg_abs_gap(gaps, 2)
    assert out[0] is None
    assert out[1] == (2.0 + 1.0) / 2
    assert out[2] == (1.0 + 3.0) / 2
    assert out[3] == (3.0 + 2.0) / 2


def test_avg_abs_gap_none_in_window_poisons():
    gaps = [1.0, None, 2.0, 3.0]
    out = avg_abs_gap(gaps, 2)
    assert out[1] is None  # window [1.0, None]
    assert out[2] is None  # window [None, 2.0]
    assert out[3] == (2.0 + 3.0) / 2


def test_scale_series_volatility_applies_width():
    gaps = [-2.0, 1.0, -3.0, 2.0]
    out = scale_series(gaps, "volatility", width=2.0, window=2, atr=None)
    assert out[0] is None
    assert out[1] == 2.0 * 1.5  # width * avgAbsGap


def test_scale_series_atr_applies_width():
    gaps = [0.0, 0.0, 0.0]
    atr = [None, 4.0, 5.0]
    out = scale_series(gaps, "atr", width=2.0, window=50, atr=atr)
    assert out[0] is None
    assert out[1] == 8.0
    assert out[2] == 10.0


def _c(close: float, i: int) -> Candle:
    t = datetime(2024, 1, 1, tzinfo=timezone.utc).timestamp() + i * 60
    return Candle(
        time=datetime.fromtimestamp(t, tz=timezone.utc),
        open=close,
        high=close + 1,
        low=close - 1,
        close=close,
        volume=100,
    )


def test_row_gap_series_comparison_orientation():
    candles = [_c(c, i) for i, c in enumerate([98, 99, 100, 101])]
    node = parse("candle.close > 100")
    gaps = row_gap_series(node, candles, "MINUTE", {})
    assert gaps == [98 - 100, 99 - 100, 100 - 100, 101 - 100]


def test_row_closeness_hits_one_when_firing():
    candles = [_c(c, i) for i, c in enumerate([90, 95, 100, 105, 110, 100])]
    node = parse("candle.close > 100")
    norm = Norm(basis="volatility", width=1.0, window=2, atr_length=14)
    out = row_closeness(node, candles, "MINUTE", {}, norm)
    # bars where close > 100 fire -> 1.0; early bars undefined until window fills
    assert out[3] == 1.0  # candle.close 105 > 100
    assert out[4] == 1.0  # candle.close 110 > 100
    assert 0.0 <= out[5] <= 1.0  # candle.close 100, not firing, some warmth


def test_row_closeness_cross_is_symmetric_line_proximity():
    # a and b equal on a bar -> proximity 1 regardless of side
    candles = [_c(c, i) for i, c in enumerate([100, 100, 100, 100])]
    node = parse("crossAbove(candle.close, 100)")
    norm = Norm(basis="volatility", width=1.0, window=2, atr_length=14)
    out = row_closeness(node, candles, "MINUTE", {}, norm)
    # gap |close - 100| is 0 everywhere -> scale is 0 -> undefined (no spread);
    # this documents the degenerate all-equal case.
    assert out[-1] is None or out[-1] == 1.0


def test_group_fold_and_takes_min_or_none_poisons():
    candles = [_c(c, i) for i, c in enumerate([100, 100, 100, 100, 100, 99])]
    rows = [parse("candle.close > 100"), parse("candle.close < 200")]
    norm = Norm(basis="volatility", width=5.0, window=2, atr_length=14)
    out = group_closeness(rows, "AND", candles, "MINUTE", {}, norm)
    # both rows must be defined; AND folds to the min of the two
    per = [row_closeness(r, candles, "MINUTE", {}, norm) for r in rows]
    for i in range(len(candles)):
        vals = [p[i] for p in per]
        if any(v is None for v in vals):
            assert out[i] is None
        else:
            assert out[i] == min(vals)


def test_group_fold_or_takes_max():
    candles = [_c(c, i) for i, c in enumerate([90, 95, 100, 105, 110, 100])]
    rows = [parse("candle.close > 108"), parse("candle.close > 100")]
    norm = Norm(basis="volatility", width=5.0, window=2, atr_length=14)
    out = group_closeness(rows, "OR", candles, "MINUTE", {}, norm)
    per = [row_closeness(r, candles, "MINUTE", {}, norm) for r in rows]
    for i in range(len(candles)):
        vals = [p[i] for p in per]
        if any(v is None for v in vals):
            assert out[i] is None
        else:
            assert out[i] == max(vals)


def test_group_empty_rows_all_none():
    candles = [_c(100, i) for i in range(3)]
    norm = Norm(basis="volatility", width=5.0, window=2, atr_length=14)
    assert group_closeness([], "AND", candles, "MINUTE", {}, norm) == [None, None, None]


def test_aggregate_buckets_by_display_opens():
    # base at 60s; display bars open at 0 and 180 -> 3 base bars per display bar
    base_times = [0, 60, 120, 180, 240, 300]
    base_vals = [0.2, 0.8, 0.5, None, 0.4, 0.9]
    opens = [0, 180]
    t_max, v_max = aggregate_to_display(base_times, base_vals, opens, "max")
    assert t_max == [0, 180]
    assert v_max == [0.8, 0.9]
    _, v_last = aggregate_to_display(base_times, base_vals, opens, "last")
    assert v_last == [0.5, 0.9]   # last DEFINED in each bucket
    _, v_avg = aggregate_to_display(base_times, base_vals, opens, "avg")
    assert v_avg[0] == (0.2 + 0.8 + 0.5) / 3
    assert v_avg[1] == (0.4 + 0.9) / 2


def test_aggregate_same_timeframe_is_identity():
    # display opens == base times -> one base bar per display bar, values pass through
    base_times = [0, 60, 120]
    base_vals = [0.3, None, 0.7]
    t, v = aggregate_to_display(base_times, base_vals, base_times, "max")
    assert t == [0, 60, 120]
    assert v == [0.3, None, 0.7]


def test_aggregate_respects_non_epoch_aligned_display_opens():
    # Weekly-style: display bars open Monday-anchored, NOT epoch (Thursday) aligned.
    # Base daily bars must fold into the display bar whose open is at/just before
    # them, so a naive floor-to-604800 would have mis-bucketed these.
    mon1, mon2 = 1_720_396_800, 1_721_001_600  # 2024-07-08, 2024-07-15 (Mondays), 7 days apart
    base_times = [mon1, mon1 + 86400, mon1 + 2 * 86400, mon2, mon2 + 86400]
    base_vals = [0.2, 0.6, 0.4, 0.9, 0.1]
    t, v = aggregate_to_display(base_times, base_vals, [mon1, mon2], "max")
    assert t == [mon1, mon2]
    assert v == [0.6, 0.9]


def test_aggregate_base_before_first_display_open_is_dropped():
    # A base bar earlier than any display open has no home and is skipped.
    base_times = [0, 100, 200]
    base_vals = [0.5, 0.7, 0.9]
    t, v = aggregate_to_display(base_times, base_vals, [100], "max")
    assert t == [100]
    assert v == [0.9]  # 0.7 and 0.9 fold in; the t=0 bar is dropped


def test_aggregate_empty_bucket_is_none():
    base_times = [0, 60]
    base_vals = [None, None]
    _, v = aggregate_to_display(base_times, base_vals, [0, 60], "max")
    assert v == [None, None]


def _oc(open_: float, close: float, i: int) -> Candle:
    t = datetime(2024, 1, 1, tzinfo=timezone.utc).timestamp() + i * 60
    return Candle(
        time=datetime.fromtimestamp(t, tz=timezone.utc),
        open=open_,
        high=max(open_, close) + 1,
        low=min(open_, close) - 1,
        close=close,
        volume=100,
    )


def test_predicate_row_closeness_binary():
    candles = [_oc(o, c, i) for i, (o, c) in enumerate([(10, 11), (11, 10), (10, 10)])]
    norm = Norm(basis="volatility", width=1.0, window=2, atr_length=14)
    vals = row_closeness(parse("bearish(candle)"), candles, "MINUTE_5", {}, norm)
    assert vals == [0.0, 1.0, 0.0]


def test_chain_closeness_is_min_of_link_closeness():
    candles = [_c(c, i) for i, c in enumerate([90, 95, 100, 105, 110, 100])]
    close = N.Candle("close", 0, 0)
    p1 = N.Compare(">", close, N.Num(108, 0, 0), 0, 0)
    p2 = N.Compare(">", close, N.Num(100, 0, 0), 0, 0)
    chain = N.Chain([p1, p2], 0, 0)
    norm = Norm(basis="volatility", width=5.0, window=2, atr_length=14)
    out = row_closeness(chain, candles, "MINUTE", {}, norm)
    c1 = row_closeness(p1, candles, "MINUTE", {}, norm)
    c2 = row_closeness(p2, candles, "MINUTE", {}, norm)
    for i in range(len(candles)):
        if c1[i] is None or c2[i] is None:
            assert out[i] is None
        else:
            assert out[i] == min(c1[i], c2[i])


def test_row_gap_series_handles_an_equality_row():
    # Regression guard for the closeness route: an == rule must not raise.
    c = [_c(x, i) for i, x in enumerate([1, 2, 3])]
    gaps = row_gap_series(parse("candle.close == 2"), c, "MINUTE", {})
    assert gaps == [-1.0, 0.0, -1.0]


def _fake_rsi(events):
    """An RSI pane whose bearDiv series is the given 0/1 list."""
    import dataclasses

    from auto_trader.indicators.registry import ResolvedInstance, resolve_instances

    real = resolve_instances({"RSI": {"type": "RSI", "calcParams": [14], "extendData": {}}})["RSI"]
    spec = dataclasses.replace(real.spec, series=lambda cfg, out, candles, bh: list(events),
                               warmup=lambda cfg, out: 0)
    return {"RSI": ResolvedInstance(type="RSI", config=real.config, spec=spec)}


def test_bare_event_closeness_is_binary():
    # A bare `RSI.bearDiv` is `RSI.bearDiv > 0` underneath. Through the gap
    # path a 0 bar would read gap 0 = "holds" = 1.0, so it must stay binary.
    candles = [_oc(o, c, i) for i, (o, c) in enumerate([(10, 12), (12, 9), (9, 11), (11, 13)])]
    events = [0.0, 1.0, 0.0, 1.0]
    for basis in ("atr", "volatility"):
        norm = Norm(basis=basis, width=1.0, window=2, atr_length=2)
        vals = row_closeness(parse("RSI.bearDiv"), candles, "MINUTE_5", {}, norm, _fake_rsi(events))
        assert vals == [0.0, 1.0, 0.0, 1.0], basis
        neg = row_closeness(parse("not RSI.bearDiv"), candles, "MINUTE_5", {}, norm, _fake_rsi(events))
        assert neg == [1.0, 0.0, 1.0, 0.0], basis
