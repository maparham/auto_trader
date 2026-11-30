from __future__ import annotations

import dataclasses
from dataclasses import dataclass

from auto_trader.strategy.expr import nodes as N
from auto_trader.strategy.expr.registry import FUNCS, INDICATORS, WRAPPERS


@dataclass(frozen=True, slots=True)
class Literal:
    ordinal: int
    value: float
    start: int
    end: int
    label: str


def _render(node: N.Node) -> str:
    if isinstance(node, N.Call):
        args = ", ".join(_render(a) for a in node.args)
        return f"{node.name}({args})" if node.args else node.name
    if isinstance(node, N.Num):
        return f"{node.value:g}"
    if isinstance(node, N.Candle):
        return f"candle.{node.field}" if node.field else "candle"
    if isinstance(node, N.IndicatorRef):
        # Exactly as authored: the label a user reads back in the sweep axis.
        return f"{node.instance}.{node.output}"
    if isinstance(node, N.Entry):
        return "entry"
    if isinstance(node, N.Field):
        return f"{_render(node.base)}.{node.name}"
    if isinstance(node, N.Offset):
        return f"{_render(node.base)}[-{node.n}]"
    if isinstance(node, N.Tf):
        return f"{_render(node.base)}@{node.tf}"
    if isinstance(node, N.Unary):
        return f"-{_render(node.operand)}"
    if isinstance(node, N.Binary):
        return f"{_render(node.left)} {node.op} {_render(node.right)}"
    if isinstance(node, N.Compare):
        return f"{_render(node.left)} {node.op} {_render(node.right)}"
    if isinstance(node, N.Cross):
        return f"{node.fn}({_render(node.a)}, {_render(node.b)})"
    if isinstance(node, N.Predicate):
        return f"{node.fn}({_render(node.base)})"
    if isinstance(node, N.Count):
        return f"count({_render(node.cond)}, {_render(node.window)})"
    if isinstance(node, N.BarsSinceEntry):
        return "barsSinceEntry"
    return "?"


def _has_indicator(node: N.Node) -> bool:
    if isinstance(node, N.IndicatorRef):
        # A chart-instance output is an indicator term just like EMA(20), so a
        # numeric factor multiplying it is a multiplier, not a bare constant.
        return True
    if isinstance(node, N.Call) and node.name in INDICATORS:
        return True
    if isinstance(node, N.Call):
        return any(_has_indicator(a) for a in node.args)
    if isinstance(node, (N.Field, N.Offset, N.Tf)):
        return _has_indicator(node.base)
    if isinstance(node, N.Unary):
        return _has_indicator(node.operand)
    if isinstance(node, N.Binary):
        return _has_indicator(node.left) or _has_indicator(node.right)
    if isinstance(node, N.Predicate):
        return _has_indicator(node.base)
    if isinstance(node, N.Count):
        return True  # a count term behaves like an indicator for multiplier labeling
    return False


def _collect(node: N.Node, label: str, out: list[tuple[N.Num, str]]) -> None:
    if isinstance(node, N.Num):
        out.append((node, label))
        return
    if isinstance(node, (N.Candle, N.Entry, N.BarsSinceEntry)):
        return
    if isinstance(node, N.Field):
        _collect(node.base, label, out)
        return
    if isinstance(node, N.Offset):
        _collect(node.base, label, out)
        # The parser stores the bar offset as an int and drops the numeric
        # token span, so synthesize it from the Offset span: the digits sit
        # just before the closing "]" (node.end points one past it).
        synth_end = node.end - 1
        synth_start = synth_end - len(str(node.n))
        out.append((N.Num(float(node.n), synth_start, synth_end), "bar offset"))
        return
    if isinstance(node, N.Tf):
        _collect(node.base, label, out)
        return
    if isinstance(node, N.Unary):
        _collect(node.operand, label, out)
        return
    if isinstance(node, N.Binary):
        if node.op == "*":
            # a numeric factor multiplied by an indicator-bearing term is a multiplier
            for a, b in ((node.left, node.right), (node.right, node.left)):
                if isinstance(a, N.Num) and _has_indicator(b):
                    out.append((a, f"multiplier of {_render(b)}"))
                else:
                    _collect(a, "constant", out) if isinstance(a, N.Num) else _collect(a, label, out)
            return
        _collect(node.left, label, out)
        _collect(node.right, label, out)
        return
    if isinstance(node, N.Call):
        if node.name in FUNCS:
            for a in node.args:
                _collect(a, label, out)
            return
        if node.name in WRAPPERS:
            # Arity is NOT guaranteed here: /api/expr/literals computes literals
            # from a parsed but UNVALIDATED node, so a half-typed `slope.x` or
            # `avg(x)` reaches this branch with fewer args than the wrapper
            # takes. Missing args are simply skipped, so the caller gets its
            # literals (and the lint layer the typed error) instead of a 500.
            # Mirrored by the frontend's parser.ts::collect.
            if len(node.args) > 0:
                _collect(node.args[0], label, out)
            if len(node.args) > 1:
                if isinstance(node.args[1], N.Num):
                    out.append((node.args[1], f"{node.name} window"))
                else:
                    _collect(node.args[1], "constant", out)
            return
        if node.name in INDICATORS:
            kind = "anchor" if node.name == "AVWAP" else "length"
            for a in node.args:
                if isinstance(a, N.Num):
                    out.append((a, f"{node.name} {kind}"))
                else:
                    _collect(a, label, out)
            return
    if isinstance(node, N.Predicate):
        _collect(node.base, label, out)
        return
    if isinstance(node, N.Count):
        cond = node.cond
        _collect_count_cond(cond, out)
        if isinstance(node.window, N.Num):
            out.append((node.window, "count window"))
        else:
            _collect(node.window, "constant", out)
        return
    return


def _collect_count_cond(cond: N.Node, out: list[tuple[N.Num, str]]) -> None:
    """Collect literals from a condition used in count(), preserving "constant" label.
    Recursively handles BoolOp/Not while delegating other condition types."""
    if isinstance(cond, N.Predicate):
        _collect(cond.base, "constant", out)
    elif isinstance(cond, N.Cross):
        _collect(cond.a, "constant", out)
        _collect(cond.b, "constant", out)
    elif isinstance(cond, N.BoolOp):
        for p in cond.parts:
            _collect_count_cond(p, out)
    elif isinstance(cond, N.Not):
        _collect_count_cond(cond.operand, out)
    elif isinstance(cond, N.Chain):
        first = cond.parts[0]
        _collect_part_side(first, N.part_operands(first)[0], out)
        for p in cond.parts:
            _collect_part_side(p, N.part_operands(p)[1], out)
    else:  # Compare or other
        _collect(cond.left, "constant", out)
        _collect(cond.right, "constant", out)


def _collect_row(node: N.Node, out: list[tuple[N.Num, str]]) -> None:
    if isinstance(node, N.BoolOp):
        for p in node.parts:
            _collect_row(p, out)
        return
    if isinstance(node, N.Not):
        _collect_row(node.operand, out)
        return
    if isinstance(node, N.Predicate):
        _collect(node.base, "constant", out)
        return
    if isinstance(node, N.Chain):
        first = node.parts[0]
        _collect_part_side(first, N.part_operands(first)[0], out)
        for p in node.parts:
            _collect_part_side(p, N.part_operands(p)[1], out)
        return
    if isinstance(node, N.Compare):
        _collect_side(node.left, out)
        _collect_side(node.right, out)
        return
    if isinstance(node, N.Cross):
        _collect(node.a, "constant", out)
        _collect(node.b, "constant", out)
        return


def compute_literals(node: N.Row) -> list[Literal]:
    out: list[tuple[N.Num, str]] = []
    _collect_row(node, out)
    # The zero-width 0 of a bare event (`RSI.bearDiv`) is not typed text.
    out = [pair for pair in out if pair[0].start < pair[0].end]
    out.sort(key=lambda pair: pair[0].start)
    return [Literal(k, num.value, num.start, num.end, label) for k, (num, label) in enumerate(out)]


def literals(node: N.Row) -> list[Literal]:
    return compute_literals(node)


def _collect_side(side: N.Node, out: list[tuple[N.Num, str]]) -> None:
    # a bare numeric operand of the top comparison is a threshold
    if isinstance(side, N.Num):
        out.append((side, "threshold"))
        return
    _collect(side, "threshold", out)


def _collect_part_side(part: "N.Compare | N.Cross", side: N.Node,
                       out: list[tuple[N.Num, str]]) -> None:
    # A cross part's numerics follow the top-level Cross rule ("constant");
    # a compare part's follow the threshold rule.
    if isinstance(part, N.Cross):
        _collect(side, "constant", out)
    else:
        _collect_side(side, out)


def substitute(node: N.Row, overrides: dict[int, float]) -> N.Row:
    if not overrides:
        return node
    lits = compute_literals(node)
    by_pos = {lit.start: overrides[lit.ordinal] for lit in lits if lit.ordinal in overrides}

    def rewrite(n: N.Node) -> N.Node:
        if isinstance(n, N.Num):
            if n.start in by_pos:
                return dataclasses.replace(n, value=by_pos[n.start])
            return n
        if isinstance(n, (N.Candle, N.Entry)):
            return n
        if isinstance(n, N.Field):
            return dataclasses.replace(n, base=rewrite(n.base))
        if isinstance(n, N.Offset):
            synth_start = n.end - 1 - len(str(n.n))
            new_n = int(by_pos[synth_start]) if synth_start in by_pos else n.n
            return dataclasses.replace(n, base=rewrite(n.base), n=new_n)
        if isinstance(n, N.Tf):
            return dataclasses.replace(n, base=rewrite(n.base))
        if isinstance(n, N.Unary):
            return dataclasses.replace(n, operand=rewrite(n.operand))
        if isinstance(n, N.Binary):
            return dataclasses.replace(n, left=rewrite(n.left), right=rewrite(n.right))
        if isinstance(n, N.Predicate):
            return dataclasses.replace(n, base=rewrite(n.base))
        if isinstance(n, N.Count):
            return dataclasses.replace(n, cond=rewrite(n.cond), window=rewrite(n.window))
        if isinstance(n, N.BarsSinceEntry):
            return n
        if isinstance(n, N.Call):
            return dataclasses.replace(n, args=[rewrite(a) for a in n.args])
        if isinstance(n, N.Compare):
            return dataclasses.replace(n, left=rewrite(n.left), right=rewrite(n.right))
        if isinstance(n, N.Cross):
            return dataclasses.replace(n, a=rewrite(n.a), b=rewrite(n.b))
        if isinstance(n, N.Chain):
            return dataclasses.replace(n, parts=[rewrite(p) for p in n.parts])
        if isinstance(n, N.BoolOp):
            return dataclasses.replace(n, parts=[rewrite(p) for p in n.parts])
        if isinstance(n, N.Not):
            return dataclasses.replace(n, operand=rewrite(n.operand))
        return n

    return rewrite(node)  # type: ignore[return-value]
