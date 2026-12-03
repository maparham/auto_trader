"""The coded-exit wrapper carries panel-authored expression exits along a coded
run: coded supplies entries, an exit-only ExprRuleStrategy contributes exits."""

from datetime import datetime, timedelta, timezone

import pytest

from chartkar.core.models import Candle, Side, Signal
from chartkar.strategy.base import Context, Strategy
from chartkar.strategy.coded import CodedWithExprExits
from chartkar.strategy.expr.evaluate import compile_row
from chartkar.strategy.expr.parser import parse
from chartkar.strategy.expr.strategy import ExprRuleStrategy


def make_candles(closes):
    t0 = datetime(2026, 1, 1, tzinfo=timezone.utc)
    return [Candle(time=t0 + timedelta(hours=i), open=c, high=c, low=c,
                   close=c, volume=10) for i, c in enumerate(closes)]


class _OpenLongOnce(Strategy):
    """Minimal coded stand-in: BUY 1 on the first bar, nothing after."""
    hedged = False
    file_brackets_overridden = False

    def __init__(self):
        self._opened = False

    def on_bar(self, ctx: Context) -> list[Signal]:
        if not self._opened:
            self._opened = True
            return [Signal(Side.BUY, 1, "", leg="long")]
        return []


def test_coded_with_expr_exits_fires_exit():
    candles = make_candles([100, 100, 100, 1])  # last close plunges below EMA(2)
    resolution = "MINUTE"
    row = compile_row(parse("candle.close < EMA(2)"), candles, resolution, {})
    exits = ExprRuleStrategy([], [row], [], [], quantity=1.0)
    strat = CodedWithExprExits(_OpenLongOnce(), exits)

    ctx = Context()
    ctx.history = candles
    ctx.position_long = 1
    ctx.long_entry_price = 100.0
    out = strat.on_bar(ctx)
    assert any(s.side == Side.SELL and s.leg == "long" for s in out)
