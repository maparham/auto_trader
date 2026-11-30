"""Generic series-indicator descriptors. This module is the ONLY thing
strategy/expr/ may import from the indicator layer: the expression evaluator
resolves an IndicatorRef through a spec and never learns what a slope is.

Registering a new referenceable indicator means adding one entry here plus its
own module — no expression-layer edit."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from functools import partial
from typing import Any

from auto_trader.core.models import Candle
from auto_trader.indicators import auto_fib as _af
from auto_trader.indicators import atr as _atr
from auto_trader.indicators import candle_patterns_pane as _cp
from auto_trader.indicators import fvg as _fvg
from auto_trader.indicators import lr as _lr
from auto_trader.indicators import ma as _ma
from auto_trader.indicators import pivot_analysis as _pa
from auto_trader.indicators import pivot_bands as _pb
from auto_trader.indicators import prev_hl as _phl
from auto_trader.indicators import rsi as _rsi
from auto_trader.indicators import slope as _slope
from auto_trader.indicators import spike as _spike
from auto_trader.indicators import sr_levels as _sr
from auto_trader.indicators import sweep as _sweep
from auto_trader.indicators import trendlines as _tl
from auto_trader.indicators import vwap as _vwap


@dataclass(frozen=True, slots=True)
class IndicatorSeriesSpec:
    # (calcParams, extendData) -> an opaque config object
    parse_config: Callable[[Any, Any], Any]
    # config -> the legal output names, in pane order
    outputs: Callable[[Any], tuple[str, ...]]
    # (config, output, candles, bar_hours) -> per-bar values
    series: Callable[[Any, str, Sequence[Candle], float], list[float | None]]
    # (config, output) -> warm-up bars
    warmup: Callable[[Any, str], int]
    # config -> the instance's own timeframe pin, or None
    timeframe: Callable[[Any], str | None]


SERIES_INDICATORS: dict[str, IndicatorSeriesSpec] = {
    "AUTO_FIB": IndicatorSeriesSpec(
        parse_config=_af.parse_auto_fib_config,
        outputs=_af.auto_fib_outputs,
        series=_af.auto_fib_series,
        warmup=_af.auto_fib_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "AVWAP": IndicatorSeriesSpec(
        parse_config=_vwap.parse_avwap_config,
        outputs=_vwap.avwap_outputs,
        series=_vwap.avwap_pane_series,
        warmup=_vwap.vwap_warmup,
        timeframe=lambda cfg: None,
    ),
    "ATR": IndicatorSeriesSpec(
        parse_config=_atr.parse_atr_config,
        outputs=_atr.atr_outputs,
        series=_atr.atr_pane_series,
        warmup=_atr.atr_warmup,
        timeframe=lambda cfg: None,
    ),
    "CANDLE_PATTERNS": IndicatorSeriesSpec(
        parse_config=_cp.parse_candle_patterns_config,
        outputs=_cp.candle_patterns_outputs,
        series=_cp.candle_patterns_series,
        warmup=_cp.candle_patterns_warmup,
        timeframe=lambda cfg: None,
    ),
    "FVG": IndicatorSeriesSpec(
        parse_config=_fvg.parse_fvg_config,
        outputs=_fvg.fvg_outputs,
        series=_fvg.fvg_series,
        warmup=_fvg.fvg_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "EMA": IndicatorSeriesSpec(
        parse_config=partial(_ma.parse_ma_config, template="ema"),
        outputs=_ma.ma_outputs,
        series=_ma.ma_pane_series,
        warmup=_ma.ma_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "LR": IndicatorSeriesSpec(
        parse_config=_lr.parse_lr_config,
        outputs=_lr.lr_outputs,
        series=_lr.lr_series,
        warmup=_lr.lr_warmup,
        timeframe=lambda cfg: None,
    ),
    "MA": IndicatorSeriesSpec(
        parse_config=partial(_ma.parse_ma_config, template="sma"),
        outputs=_ma.ma_outputs,
        series=_ma.ma_pane_series,
        warmup=_ma.ma_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "PIVOT_BANDS": IndicatorSeriesSpec(
        parse_config=_pb.parse_pivot_bands_config,
        outputs=_pb.pivot_bands_outputs,
        series=_pb.pivot_bands_series,
        warmup=_pb.pivot_bands_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "PIVOT_ANALYSIS": IndicatorSeriesSpec(
        parse_config=_pa.parse_pivot_analysis_config,
        outputs=_pa.pivot_analysis_outputs,
        series=_pa.pivot_analysis_series,
        warmup=_pa.pivot_analysis_warmup,
        timeframe=lambda cfg: None,
    ),
    "PREV_HL": IndicatorSeriesSpec(
        parse_config=_phl.parse_prev_hl_config,
        outputs=_phl.prev_hl_outputs,
        series=_phl.prev_hl_series,
        warmup=_phl.prev_hl_warmup,
        timeframe=lambda cfg: None,
    ),
    "RSI": IndicatorSeriesSpec(
        parse_config=_rsi.parse_rsi_config,
        outputs=_rsi.rsi_outputs,
        series=_rsi.rsi_pane_series,
        warmup=_rsi.rsi_warmup,
        timeframe=lambda cfg: None,
    ),
    "SPIKE": IndicatorSeriesSpec(
        parse_config=_spike.parse_spike_config,
        outputs=_spike.spike_outputs,
        series=_spike.spike_series,
        warmup=_spike.spike_warmup,
        timeframe=lambda cfg: None,
    ),
    "SWEEP": IndicatorSeriesSpec(
        parse_config=_sweep.parse_sweep_config,
        outputs=_sweep.sweep_outputs,
        series=_sweep.sweep_series,
        warmup=_sweep.sweep_warmup,
        timeframe=lambda cfg: None,
    ),
    "SR_LEVELS": IndicatorSeriesSpec(
        parse_config=_sr.parse_sr_config,
        outputs=_sr.sr_outputs,
        series=_sr.sr_series,
        warmup=_sr.sr_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "SLOPE": IndicatorSeriesSpec(
        parse_config=_slope.parse_slope_config,
        outputs=_slope.slope_outputs,
        series=_slope.slope_series,
        warmup=_slope.slope_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "TRENDLINES": IndicatorSeriesSpec(
        parse_config=_tl.parse_trendlines_config,
        outputs=_tl.trendlines_outputs,
        series=_tl.trendlines_series,
        warmup=_tl.trendlines_warmup,
        timeframe=lambda cfg: cfg.timeframe,
    ),
    "VWAP": IndicatorSeriesSpec(
        parse_config=_vwap.parse_vwap_config,
        outputs=_vwap.vwap_outputs,
        series=_vwap.vwap_series,
        warmup=_vwap.vwap_warmup,
        timeframe=lambda cfg: None,
    ),
}


@dataclass(frozen=True, slots=True)
class ResolvedInstance:
    type: str
    config: Any
    spec: IndicatorSeriesSpec


def event_outputs(inst: ResolvedInstance) -> frozenset[str]:
    """The instance's 0/1 event outputs (alert_specs EVENT), which a rule may
    write bare as a condition. Lazy import: alert_specs imports this module."""
    from auto_trader.indicators.alert_specs import ALERT_SPECS

    spec = ALERT_SPECS.get(inst.type)
    if spec is None:
        return frozenset()
    return frozenset(k for k, v in spec.outputs(inst.config).items() if v.kind == "event")


def instance_type_of(instance_id: str) -> str:
    """Best-effort fallback for a payload that omits `type` (the frontend's
    collectExprInstances never does). `mintInstanceId` (frontend indicators.ts)
    names the first instance after its type; later instances get a sequential
    number ("SLOPE2", "ATR1") which this split cannot decode — only legacy
    "#<rand>" ids from earlier builds are recoverable here."""
    return instance_id.split("#", 1)[0]


def resolve_instances(raw: dict[str, dict]) -> dict[str, ResolvedInstance]:
    """Parse the request's instance map. Unregistered types are skipped, not
    raised: a chart legitimately carries MACD/BOLL panes that no rule can
    reference, and shipping them must not 500."""
    out: dict[str, ResolvedInstance] = {}
    for instance_id, payload in (raw or {}).items():
        payload = payload or {}
        ind_type = payload.get("type") or instance_type_of(instance_id)
        spec = SERIES_INDICATORS.get(ind_type)
        if spec is None:
            continue
        cfg = spec.parse_config(payload.get("calcParams"), payload.get("extendData"))
        out[instance_id] = ResolvedInstance(ind_type, cfg, spec)
    return out
