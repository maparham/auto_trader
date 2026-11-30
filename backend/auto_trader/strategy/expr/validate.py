from __future__ import annotations

from typing import TYPE_CHECKING

from auto_trader.strategy.expr import nodes as N
from auto_trader.strategy.expr.errors import ExprError
from auto_trader.strategy.expr.lines import line_key
from auto_trader.strategy.expr.registry import CROSSES, FUNCS, INDICATORS, WRAPPERS
from auto_trader.strategy.expr.tfs import tf_resolution

if TYPE_CHECKING:
    from auto_trader.indicators.registry import ResolvedInstance


def validate(node: N.Row, *, is_exit: bool,
             instances: "dict[str, ResolvedInstance] | None" = None) -> None:
    if isinstance(node, N.BoolOp):
        for p in node.parts:
            validate(p, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Not):
        validate(node.operand, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Chain):
        for p in node.parts:
            left, right = N.part_operands(p)
            _walk(left, is_exit=is_exit, instances=instances)
            _walk(right, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Cross):
        _walk(node.a, is_exit=is_exit, instances=instances)
        _walk(node.b, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Predicate):
        _check_predicate(node)
        return
    _walk(node.left, is_exit=is_exit, instances=instances)
    _walk(node.right, is_exit=is_exit, instances=instances)
    if N.is_bare_event(node):
        _check_bare_event(node.left, instances)


def _check_bare_event(value: N.Node,
                      instances: "dict[str, ResolvedInstance] | None") -> None:
    """A bare `RSI.bearDiv` row means `> 0`, which only reads right for a 0/1
    event output. A level like RSI.value must be compared explicitly."""
    from auto_trader.indicators.registry import event_outputs

    ref = N.ref_root(value)
    inst = (instances or {}).get(ref.instance) if ref is not None else None
    if ref is None or inst is None:
        return  # _walk already reported it
    if ref.output not in event_outputs(inst):
        name = f"{ref.instance}.{ref.output}"
        raise ExprError(
            "not_an_event",
            f"{name} is a number, not a yes/no event. Compare it with a value.",
            value.start, value.end,
        )


def validate_value(node: N.Node,
                   instances: "dict[str, ResolvedInstance] | None" = None) -> None:
    """Validate a bare value node (a screen column like RSI(14)), not a row.
    Thin public wrapper around the value walker so callers outside this
    module (core/screen_eval.py) don't reach into the private `_walk`."""
    _walk(node, is_exit=False, instances=instances)


def _check_predicate(node: N.Predicate) -> None:
    """A predicate's argument must bottom out in a bare `candle` (no field),
    wrapped only by offsets and at most one timeframe pin."""
    base = node.base
    while isinstance(base, (N.Offset, N.Tf)):
        if isinstance(base, N.Tf) and tf_resolution(base.tf) is None:
            raise ExprError(
                "unknown_tf",
                f"Unknown timeframe {base.tf}. Use a number and a unit, like 7m, 6H, 2D, 3W or 2M.",
                base.start, base.end,
            )
        base = base.base
    if not (isinstance(base, N.Candle) and base.field is None):
        raise ExprError(
            "bad_predicate_arg",
            f"{node.fn} takes a candle, like {node.fn}(candle).",
            node.start, node.end,
        )


def _contains_entry_kind(node: N.Node) -> bool:
    """True if `node`'s subtree contains an entry-based value (entry or
    barsSinceEntry) — used to keep those out of wrappers/indicators, which are
    expected to compute over a plain series and would otherwise crash trying to
    evaluate an entry-scoped operand with no active position."""
    if isinstance(node, (N.Entry, N.BarsSinceEntry)):
        return True
    if isinstance(node, (N.Field, N.Offset, N.Tf)):
        return _contains_entry_kind(node.base)
    if isinstance(node, N.Unary):
        return _contains_entry_kind(node.operand)
    if isinstance(node, (N.Binary, N.Compare)):
        return _contains_entry_kind(node.left) or _contains_entry_kind(node.right)
    if isinstance(node, N.Cross):
        return _contains_entry_kind(node.a) or _contains_entry_kind(node.b)
    if isinstance(node, N.Chain):
        return any(_contains_entry_kind(p) for p in node.parts)
    if isinstance(node, N.Predicate):
        return _contains_entry_kind(node.base)
    if isinstance(node, N.Count):
        return _contains_entry_kind(node.cond) or _contains_entry_kind(node.window)
    if isinstance(node, N.BoolOp):
        return any(_contains_entry_kind(p) for p in node.parts)
    if isinstance(node, N.Not):
        return _contains_entry_kind(node.operand)
    if isinstance(node, N.Call):
        return any(_contains_entry_kind(a) for a in node.args)
    return False


def _candle_root(node: N.Node) -> N.Node:
    """Unwrap Offset/Tf wrappers to find the base a postfix chain bottoms out in.

    `candle@D.high` parses to Field(Tf(Candle, "D"), "high") and
    `candle[-1].open` to Field(Offset(Candle, 1), "open"): the Field's base is a
    wrapper chain rooted in a Candle (or a Call, for indicators)."""
    while isinstance(node, (N.Offset, N.Tf)):
        node = node.base
    return node


def _pinned_instance(node: N.Node,
                     instances: "dict[str, ResolvedInstance] | None") -> str | None:
    """The instance id of a ref inside `node` whose own config carries a
    timeframe pin, or None.

    A pane pinned in its own settings is an already-pinned series, so this is the
    ref-shaped counterpart of `nodes.contains_tf` — the parser's nested-pin check.
    The case list below mirrors `contains_tf` case for case on purpose: if the two
    drift, a nested pin escapes through whichever node kind only one of them
    recurses into. Keep them in step."""
    if isinstance(node, N.IndicatorRef):
        inst = (instances or {}).get(node.instance)
        if inst is not None and inst.spec.timeframe(inst.config):
            return node.instance
        return None
    if isinstance(node, (N.Field, N.Offset, N.Tf)):
        return _pinned_instance(node.base, instances)
    if isinstance(node, N.Unary):
        return _pinned_instance(node.operand, instances)
    if isinstance(node, N.Call):
        return _first(_pinned_instance(a, instances) for a in node.args)
    if isinstance(node, (N.Binary, N.Compare)):
        return _first(_pinned_instance(n, instances) for n in (node.left, node.right))
    if isinstance(node, N.Cross):
        return _first(_pinned_instance(n, instances) for n in (node.a, node.b))
    if isinstance(node, N.Chain):
        return _first(_pinned_instance(p, instances) for p in node.parts)
    if isinstance(node, N.Predicate):
        return _pinned_instance(node.base, instances)
    if isinstance(node, N.Count):
        return _first(_pinned_instance(n, instances) for n in (node.cond, node.window))
    if isinstance(node, N.BoolOp):
        return _first(_pinned_instance(p, instances) for p in node.parts)
    if isinstance(node, N.Not):
        return _pinned_instance(node.operand, instances)
    return None


def _line_in(node: N.Node) -> str | None:
    """The id of a picked line (LineRef) inside `node`, or None. A line already
    runs on its own timeframe, so an @ pin over it is refused like a nested
    pin. Same case list as `_pinned_instance`; keep them in step."""
    if isinstance(node, N.LineRef):
        return node.id
    if isinstance(node, (N.Field, N.Offset, N.Tf)):
        return _line_in(node.base)
    if isinstance(node, N.Unary):
        return _line_in(node.operand)
    if isinstance(node, N.Call):
        return _first(_line_in(a) for a in node.args)
    if isinstance(node, (N.Binary, N.Compare)):
        return _first(_line_in(n) for n in (node.left, node.right))
    if isinstance(node, N.Cross):
        return _first(_line_in(n) for n in (node.a, node.b))
    if isinstance(node, N.Chain):
        return _first(_line_in(p) for p in node.parts)
    if isinstance(node, N.Predicate):
        return _line_in(node.base)
    if isinstance(node, N.Count):
        return _first(_line_in(n) for n in (node.cond, node.window))
    if isinstance(node, N.BoolOp):
        return _first(_line_in(p) for p in node.parts)
    if isinstance(node, N.Not):
        return _line_in(node.operand)
    return None


def _first(results) -> str | None:
    """The first non-None result, or None."""
    for r in results:
        if r is not None:
            return r
    return None


def _walk(node: N.Node, *, is_exit: bool,
          instances: "dict[str, ResolvedInstance] | None" = None) -> None:
    if isinstance(node, N.Num):
        return
    if isinstance(node, N.LineRef):
        if instances is not None and line_key(node.id) not in instances:
            raise ExprError("unknown_line_ref", f"{node.id} is not one of this rule's lines.",
                            node.start, node.end)
        return
    if isinstance(node, N.Entry):
        if not is_exit:
            raise ExprError("entry_in_entry_rule", "entry is only available in exit rules.", node.start, node.end)
        return
    if isinstance(node, N.Candle):
        # A Candle reached directly as an operand must carry a real field. A
        # Candle(field=None) is legitimate only as the candle-base under a Field
        # (handled below), which never recurses into it.
        if node.field is None or node.field not in N.CANDLE_FIELDS:
            raise ExprError("bad_candle_field", "candle needs a field, like candle.close.", node.start, node.end)
        return
    if isinstance(node, N.Field):
        root = _candle_root(node.base)
        if isinstance(root, N.Candle):
            # Candle-rooted field access (candle.x / candle@D.x / candle[-1].x):
            # the field name lives on this Field node and must be a real candle
            # field. The inner Candle(field=None) is valid and is not recursed
            # into, so it does not trip the bad_candle_field check above.
            if node.name not in N.CANDLE_FIELDS:
                raise ExprError("bad_candle_field", "candle needs a field, like candle.close.", node.start, node.end)
            return
        if isinstance(root, N.Call) and root.name in {*INDICATORS, *WRAPPERS, *FUNCS}:
            # A field access on a call (e.g. EMA(9).signal): no registered
            # indicator exposes named outputs in v1, so this is always an error.
            raise ExprError("field_on_call", f"{root.name} has no named outputs.", node.start, node.end)
        if isinstance(root, N.IndicatorRef):
            # SLOPE.9.foo (or SLOPE.9[-1].foo): the ref already names an
            # output, and an output is a plain series with no sub-fields. Without
            # this the stray field would be silently discarded by the _walk below.
            raise ExprError(
                "field_on_indicator_ref",
                f"{root.instance}.{root.output} has no fields.",
                node.start, node.end,
            )
        _walk(node.base, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Tf):
        if tf_resolution(node.tf) is None:
            raise ExprError(
                "unknown_tf",
                f"Unknown timeframe {node.tf}. Use a number and a unit, like 7m, 6H, 2D, 3W or 2M.",
                node.start, node.end,
            )
        # A pane pinned in its own settings is already a pinned series; pinning
        # it again in the rule would be a nested pin, same as EMA(9)@1H@4H.
        if _pinned_instance(node.base, instances) is not None:
            raise ExprError(
                "nested_tf",
                "A timeframe pin cannot be nested inside another one.",
                node.start, node.end,
            )
        line_id = _line_in(node.base)
        if line_id is not None:
            raise ExprError(
                "line_tf_pin",
                f"{line_id} already has its own timeframe; remove the @ pin.",
                node.start, node.end,
            )
        _walk(node.base, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Offset):
        _walk(node.base, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Unary):
        _walk(node.operand, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.Binary):
        _walk(node.left, is_exit=is_exit, instances=instances)
        _walk(node.right, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.BarsSinceEntry):
        if not is_exit:
            raise ExprError("entry_in_entry_rule", "barsSinceEntry is only available in exit rules.", node.start, node.end)
        return
    if isinstance(node, N.Predicate):
        raise ExprError(
            "predicate_as_value",
            f"{node.fn}(...) is a condition — use it as a whole row or inside count(...).",
            node.start, node.end,
        )
    if isinstance(node, N.Count):
        # count's condition is any condition node (N.CONDITION_KINDS), so hand it
        # back to validate() rather than open-coding the per-kind cases here.
        validate(node.cond, is_exit=is_exit, instances=instances)
        _walk(node.window, is_exit=is_exit, instances=instances)
        return
    if isinstance(node, N.CONDITION_KINDS):
        # A condition reached in VALUE position (a comparison operand, an
        # arithmetic operand, a call argument). Predicate is handled above with
        # its own copy; everything else — Compare/Cross/Chain and now BoolOp/Not
        # — shares this one message with the parser's own value-position guard.
        raise ExprError("cross_not_toplevel", "A comparison or cross can't be used as a value.", node.start, node.end)
    if isinstance(node, N.IndicatorRef):
        inst = (instances or {}).get(node.instance)
        if inst is None:
            raise ExprError(
                "unknown_indicator_ref",
                f"No indicator named {node.instance} on this chart.",
                node.start, node.end,
            )
        available = inst.spec.outputs(inst.config)
        if node.output not in available:
            raise ExprError(
                "unknown_indicator_output",
                f"{node.instance} has no output {node.output}. "
                f"Available: {', '.join(available)}.",
                node.start, node.end,
            )
        return
    if isinstance(node, N.Call):
        if node.name in CROSSES:
            raise ExprError("cross_not_toplevel", f"{node.name} can't be used as a value.", node.start, node.end)
        if node.name in FUNCS:
            if len(node.args) != FUNCS[node.name]:
                raise ExprError("bad_arity", f"{node.name} takes {FUNCS[node.name]} argument(s).", node.start, node.end)
            for a in node.args:
                _walk(a, is_exit=is_exit, instances=instances)
            return
        if node.name in INDICATORS:
            spec = INDICATORS[node.name]
            if len(node.args) != spec.arity:
                raise ExprError("bad_arity", f"{node.name} takes {spec.arity} argument(s).", node.start, node.end)
            if any(_contains_entry_kind(a) for a in node.args):
                raise ExprError(
                    "entry_in_wrapper",
                    f"{node.name} cannot take entry-based values like entry or barsSinceEntry.",
                    node.start, node.end,
                )
            for a in node.args:
                _walk(a, is_exit=is_exit, instances=instances)
            return
        if node.name in WRAPPERS:
            if len(node.args) != WRAPPERS[node.name]:
                raise ExprError("bad_arity", f"{node.name} takes {WRAPPERS[node.name]} arguments.", node.start, node.end)
            if any(_contains_entry_kind(a) for a in node.args):
                raise ExprError(
                    "entry_in_wrapper",
                    f"{node.name} cannot take entry-based values like entry or barsSinceEntry.",
                    node.start, node.end,
                )
            for a in node.args:
                _walk(a, is_exit=is_exit, instances=instances)
            return
        inst = (instances or {}).get(node.name)
        if inst is not None and not node.args:
            # A bare pane name parses as a zero-arg call; point at an output
            # rather than claiming the name is unknown.
            outputs = inst.spec.outputs(inst.config)
            if outputs:
                raise ExprError(
                    "indicator_ref_needs_output",
                    f"{node.name} needs an output, like {node.name}.{outputs[0]}.",
                    node.start, node.end,
                )
        raise ExprError("unknown_name", f"Unknown name {node.name}.", node.start, node.end)
    raise ExprError("unknown_name", "Unknown expression.", node.start, node.end)
