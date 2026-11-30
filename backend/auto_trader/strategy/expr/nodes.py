from __future__ import annotations

from dataclasses import dataclass

from auto_trader.strategy.expr.registry import PATTERN_FN_NAMES


@dataclass(frozen=True, slots=True)
class Num:
    value: float
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Candle:
    field: str | None
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Entry:
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Call:
    name: str
    args: list["Node"]
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Field:
    base: "Node"
    name: str
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Offset:
    base: "Node"
    n: int
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Tf:
    base: "Node"
    tf: str
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Unary:
    operand: "Node"
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Binary:
    op: str
    left: "Node"
    right: "Node"
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Compare:
    op: str
    left: "Node"
    right: "Node"
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Cross:
    fn: str
    a: "Node"
    b: "Node"
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Chain:
    parts: list["Compare | Cross"]
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Predicate:
    fn: str  # "bullish" | "bearish" | a candle pattern name
    base: "Node"  # candle-rooted expression (candle, candle[-1], candle@1H, ...)
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Count:
    cond: "Node"  # a condition (CONDITION_KINDS)
    window: "Node"
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class BarsSinceEntry:
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class IndicatorRef:
    """A configured chart-indicator instance's output, e.g. SLOPE#a1b2c3.9.
    Carries NO parameters: the pane's settings are the single source of truth
    and travel on the request's `indicators` map."""
    instance: str
    output: str
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class LineRef:
    """A picked trendline, written as a bare L<n>. Its geometry travels on the
    request's `lines` map and is resolved into `instances` under line:L<n>."""
    id: str
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class BoolOp:
    op: str  # "and" | "or"
    parts: list["Node"]  # each a condition (CONDITION_KINDS)
    start: int
    end: int


@dataclass(frozen=True, slots=True)
class Not:
    operand: "Node"  # a condition (CONDITION_KINDS)
    start: int
    end: int


Node = (
    Num | Candle | Entry | Call | Field | Offset | Tf | Unary | Binary | Compare | Cross | Chain
    | Predicate | Count | BarsSinceEntry | IndicatorRef | LineRef | BoolOp | Not
)

# A parsed row: what parse() returns and validate()/compile_row() accept.
Row = Compare | Cross | Chain | Predicate | BoolOp | Not

# The node kinds that ARE conditions (usable as a row, an and/or/not operand,
# or count's first argument) as opposed to numeric values.
CONDITION_KINDS = (Compare, Cross, Chain, Predicate, BoolOp, Not)

CROSS_FNS = ("crossAbove", "crossBelow")

def ref_root(node: "Node") -> "IndicatorRef | None":
    """The IndicatorRef a value is, through any [-n] offsets and @tf pins."""
    while isinstance(node, (Offset, Tf)):
        node = node.base
    return node if isinstance(node, IndicatorRef) else None


def as_condition(node: "Node") -> "Node":
    """A bare pane output written where a condition belongs (`RSI.bearDiv`)
    reads as `RSI.bearDiv > 0`. The 0 is zero-width at the ref's end: it is no
    sweepable literal, and validate only lets 0/1 event outputs through."""
    if isinstance(node, CONDITION_KINDS) or ref_root(node) is None:
        return node
    return Compare(">", node, Num(0.0, node.end, node.end), node.start, node.end)


def is_bare_event(node: "Node") -> bool:
    """A Compare that as_condition made (its right side is the zero-width 0)."""
    return (isinstance(node, Compare) and isinstance(node.right, Num)
            and node.right.start == node.right.end)


PREDICATE_FNS = ("bullish", "bearish", *PATTERN_FN_NAMES)
CANDLE_FIELDS = ("open", "high", "low", "close", "volume", "body", "body%", "range", "range%", "wickTop", "wickBottom")


def contains_tf(node: Node) -> bool:
    if isinstance(node, Tf):
        return True
    if isinstance(node, (Field, Offset, Unary)):
        return contains_tf(node.base if not isinstance(node, Unary) else node.operand)
    if isinstance(node, Call):
        return any(contains_tf(a) for a in node.args)
    if isinstance(node, (Binary, Compare)):
        return contains_tf(node.left) or contains_tf(node.right)
    if isinstance(node, Cross):
        return contains_tf(node.a) or contains_tf(node.b)
    if isinstance(node, Chain):
        return any(contains_tf(p) for p in node.parts)
    if isinstance(node, Predicate):
        return contains_tf(node.base)
    if isinstance(node, Count):
        return contains_tf(node.cond) or contains_tf(node.window)
    if isinstance(node, BoolOp):
        return any(contains_tf(p) for p in node.parts)
    if isinstance(node, Not):
        return contains_tf(node.operand)
    return False


def first_tf(node: Node) -> str | None:
    """The first @tf pin alias in the subtree (reading order), or None. An
    operand pinned anywhere runs on that timeframe, so term attribution
    (RuleTerm.*_tf) takes the pin over the run's base resolution."""
    if isinstance(node, Tf):
        return node.tf
    if isinstance(node, (Field, Offset)):
        return first_tf(node.base)
    if isinstance(node, Unary):
        return first_tf(node.operand)
    if isinstance(node, Call):
        for a in node.args:
            tf = first_tf(a)
            if tf is not None:
                return tf
        return None
    if isinstance(node, (Binary, Compare)):
        return first_tf(node.left) or first_tf(node.right)
    if isinstance(node, Cross):
        return first_tf(node.a) or first_tf(node.b)
    if isinstance(node, Chain):
        for p in node.parts:
            tf = first_tf(p)
            if tf is not None:
                return tf
        return None
    if isinstance(node, Predicate):
        return first_tf(node.base)
    if isinstance(node, Count):
        return first_tf(node.cond) or first_tf(node.window)
    if isinstance(node, BoolOp):
        for p in node.parts:
            tf = first_tf(p)
            if tf is not None:
                return tf
        return None
    if isinstance(node, Not):
        return first_tf(node.operand)
    return None


def contains_series(node: Node) -> bool:
    """True when the subtree computes an indicator/series (a Call like EMA(9),
    slope(...), count(...), or a chart-pane IndicatorRef) — the operand kinds
    that run ON a timeframe. Price/const/entry operands stay timeframe-less
    (mirrors the structured engine's _operand_timeframe)."""
    if isinstance(node, (Call, IndicatorRef, LineRef, Count)):
        return True
    if isinstance(node, (Field, Offset, Tf)):
        return contains_series(node.base)
    if isinstance(node, Unary):
        return contains_series(node.operand)
    if isinstance(node, (Binary, Compare)):
        return contains_series(node.left) or contains_series(node.right)
    if isinstance(node, Cross):
        return contains_series(node.a) or contains_series(node.b)
    if isinstance(node, Chain):
        return any(contains_series(p) for p in node.parts)
    if isinstance(node, Predicate):
        return contains_series(node.base)
    if isinstance(node, BoolOp):
        return any(contains_series(p) for p in node.parts)
    if isinstance(node, Not):
        return contains_series(node.operand)
    return False


def _constant_value(node: Node) -> bool:
    """True when the subtree is a literal numeric expression (Num combined by
    arithmetic only) — the same value at every bar, for any entry."""
    if isinstance(node, Num):
        return True
    if isinstance(node, Unary):
        return _constant_value(node.operand)
    if isinstance(node, Binary):
        return _constant_value(node.left) and _constant_value(node.right)
    return False


def is_constant(node: Node) -> bool:
    """True when the condition's truth is bar- and entry-independent: literal
    comparisons combined by and/or/not/chains only (the baselines' `1==1`).
    Anything touching a candle, series, entry, pattern or cross is not
    constant. Lets evaluate() answer once instead of per bar."""
    if isinstance(node, Not):
        return is_constant(node.operand)
    if isinstance(node, (BoolOp, Chain)):
        return all(is_constant(p) for p in node.parts)
    if isinstance(node, Compare):
        return _constant_value(node.left) and _constant_value(node.right)
    return False


def contains_bars_since_entry(node: Node) -> bool:
    if isinstance(node, BarsSinceEntry):
        return True
    if isinstance(node, (Field, Offset, Unary)):
        return contains_bars_since_entry(node.base if not isinstance(node, Unary) else node.operand)
    if isinstance(node, Call):
        return any(contains_bars_since_entry(a) for a in node.args)
    if isinstance(node, (Binary, Compare)):
        return contains_bars_since_entry(node.left) or contains_bars_since_entry(node.right)
    if isinstance(node, Cross):
        return contains_bars_since_entry(node.a) or contains_bars_since_entry(node.b)
    if isinstance(node, Chain):
        return any(contains_bars_since_entry(p) for p in node.parts)
    if isinstance(node, Predicate):
        return contains_bars_since_entry(node.base)
    if isinstance(node, Count):
        return contains_bars_since_entry(node.cond) or contains_bars_since_entry(node.window)
    if isinstance(node, BoolOp):
        return any(contains_bars_since_entry(p) for p in node.parts)
    if isinstance(node, Not):
        return contains_bars_since_entry(node.operand)
    return False


def part_operands(part: "Compare | Cross") -> "tuple[Node, Node]":
    """A chain part's (left, right) operands regardless of its shape."""
    if isinstance(part, Cross):
        return part.a, part.b
    return part.left, part.right
